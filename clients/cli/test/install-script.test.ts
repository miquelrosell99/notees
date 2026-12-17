import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";

import { afterAll, describe, expect, it } from "vitest";

const SCRIPT = join(dirname(import.meta.filename), "../scripts/install.sh");
const tempDirs: string[] = [];

function makeRelease(): { root: string; installDir: string; psLog: string; psState: string; fakePs: string; env: Record<string, string> } {
  const root = mkdtempSync(join(tmpdir(), "notees-install-test-"));
  tempDirs.push(root);
  const tagDir = join(root, "release", "cli-v9.9.9");
  mkdirSync(tagDir, { recursive: true });
  const bundle = "#!/usr/bin/env node\nconsole.log(\"9.9.9\");\n";
  writeFileSync(join(tagDir, "cli.mjs"), bundle);
  writeFileSync(join(tagDir, "cli.mjs.sha256"), `${createHash("sha256").update(bundle).digest("hex")}  cli.mjs\n`);

  const installDir = join(root, ".local", "bin");
  const psLog = join(root, "ps-calls.log");
  const psState = join(root, "ps-state.txt");
  const fakePs = join(root, "fake-powershell.sh");
  writeFileSync(
    fakePs,
    [
      "#!/usr/bin/env bash",
      `printf '%s\\n' "$*" >> "${psLog}"`,
      `if [ -f "${psState}" ]; then echo "already-present"; else touch "${psState}"; echo "added"; fi`,
      "",
    ].join("\n"),
  );
  chmodSync(fakePs, 0o755);

  return {
    root,
    installDir,
    psLog,
    psState,
    fakePs,
    env: {
      ...process.env,
      NOTEES_RELEASE_BASE: `file://${join(root, "release")}`,
      NOTEES_INSTALL_DIR: installDir,
      NOTEES_SKIP_SQLITE: "1",
      NOTEES_INSTALL_OS: "MINGW64_NT-10.0",
      NOTEES_POWERSHELL: fakePs,
    },
  };
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe("scripts/install.sh on Windows", () => {
  it("writes the note cmd shim and adds the install dir to the user PATH once", () => {
    const ctx = makeRelease();
    const run = spawnSync("bash", [SCRIPT, "cli-v9.9.9"], { env: ctx.env, encoding: "utf8" });
    expect(run.status).toBe(0);
    expect(existsSync(join(ctx.installDir, "notees.cmd"))).toBe(true);
    expect(readFileSync(join(ctx.installDir, "notees.cmd"), "utf8")).toContain('node "%~dp0notees.mjs" %*');
    expect(readFileSync(ctx.psLog, "utf8").trim()).toContain(`-Dir ${ctx.installDir}`);
    expect(run.stderr).toContain("added");

    const second = spawnSync("bash", [SCRIPT, "cli-v9.9.9"], { env: ctx.env, encoding: "utf8" });
    expect(second.status).toBe(0);
    expect(second.stderr).toContain("already on the user PATH");
  });

  it("--no-add-to-path skips the PowerShell user-PATH update", () => {
    const ctx = makeRelease();
    const run = spawnSync("bash", [SCRIPT, "cli-v9.9.9", "--no-add-to-path"], { env: ctx.env, encoding: "utf8" });
    expect(run.status).toBe(0);
    expect(existsSync(ctx.psLog)).toBe(false);
    expect(run.stderr).toContain("make sure");
  });
});
