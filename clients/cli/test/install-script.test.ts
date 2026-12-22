import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createHash, createPrivateKey, createPublicKey, randomBytes } from "node:crypto";

import { afterAll, describe, expect, it } from "vitest";

import { signMinisign } from "../src/release-sign.js";

const SCRIPT = join(dirname(import.meta.filename), "../scripts/install.sh");
const tempDirs: string[] = [];

const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

/** The raw ed25519 public half of a throwaway signing seed (test releases). */
function rawPubkeyFromSeed(seedB64: string): string {
  const seed = Buffer.from(seedB64, "base64");
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, seed]), format: "der", type: "pkcs8" });
  const spki = createPublicKey(privateKey).export({ format: "der", type: "spki" });
  return Buffer.from(spki.subarray(spki.length - 32)).toString("base64");
}

function makeRelease(): { root: string; installDir: string; psLog: string; psState: string; fakePs: string; env: Record<string, string>; bundle: string } {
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
    bundle,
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

/** The schema-1 index document install.sh resolves (stable channel only). */
function makeManifestEntry(fields: { sha256: string; signature: string }): string {
  return JSON.stringify({
    schema: 1,
    generatedAt: "2026-12-22T00:00:00Z",
    components: {
      cli: {
        stable: {
          version: "9.9.9",
          tag: "cli-v9.9.9",
          sha256: fields.sha256,
          signature: fields.signature,
          minNode: 22,
          url: "https://example.invalid/cli.mjs",
        },
        nightly: null,
      },
    },
  });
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

describe("scripts/install.sh manifest-first resolution", () => {
  type Ctx = ReturnType<typeof makeRelease>;

  function makeManifestRelease(options: {
    /** build the manifest fields from the fixture + the throwaway signing seed
     *  (the env pins that seed's pubkey as the release key) */
    manifest: (ctx: Ctx, seedB64: string) => { sha256: string; signature: string };
    /** write the releases-API fallback stub (the manifest-wins test leaves it
     *  out: a fallback to the API would die on the missing file, so a clean
     *  install proves the manifest drove the resolution) */
    apiStub?: boolean;
    /** point the manifest URL at a missing file to force the API fallback */
    manifestMissing?: boolean;
  }): { ctx: Ctx; env: Record<string, string> } {
    const ctx = makeRelease();
    const seedB64 = randomBytes(32).toString("base64");
    writeFileSync(join(ctx.root, "release-index.json"), makeManifestEntry(options.manifest(ctx, seedB64)));
    if (options.apiStub) {
      writeFileSync(join(ctx.root, "api-releases.json"), JSON.stringify([{ tag_name: "cli-v9.9.9" }]));
    }
    const manifestUrl = options.manifestMissing
      ? `file://${join(ctx.root, "no-such-index.json")}`
      : `file://${join(ctx.root, "release-index.json")}`;
    const env = {
      ...ctx.env,
      NOTEES_RELEASE_INDEX: manifestUrl,
      NOTEES_RELEASE_API: `file://${join(ctx.root, "api-releases.json")}`,
      NOTEES_RELEASE_PUBKEY: rawPubkeyFromSeed(seedB64),
    };
    return { ctx, env };
  }

  it("resolves from the signed manifest and verifies its inline signature", () => {
    const { ctx, env } = makeManifestRelease({
      manifest: (c, seed) => ({
        sha256: createHash("sha256").update(c.bundle).digest("hex"),
        signature: signMinisign(Buffer.from(c.bundle), seed, "timestamp:1"),
      }),
    });
    // No API stub on disk: a fallback to the releases API would die here, so
    // a clean install proves the manifest drove the resolution.
    const run = spawnSync("bash", [SCRIPT], { env, encoding: "utf8" });
    expect(run.status).toBe(0);
    expect(run.stderr).toContain("release signature verified");
    expect(readFileSync(join(ctx.installDir, "notees.mjs"), "utf8")).toBe(ctx.bundle);
  });

  it("falls back to the releases API when the manifest is unreachable", () => {
    const { ctx, env } = makeManifestRelease({
      manifest: () => ({
        sha256: createHash("sha256").update("unused").digest("hex"),
        signature: signMinisign(Buffer.from("unused"), randomBytes(32).toString("base64"), "timestamp:1"),
      }),
      apiStub: true,
      manifestMissing: true,
    });
    const run = spawnSync("bash", [SCRIPT], { env, encoding: "utf8" });
    expect(run.status).toBe(0);
    expect(run.stderr).toContain("verified by checksum only");
    expect(readFileSync(join(ctx.installDir, "notees.mjs"), "utf8")).toContain("9.9.9");
  });

  it("a manifest checksum that does not match the bundle refuses the install", () => {
    const { ctx, env } = makeManifestRelease({
      manifest: (c, seed) => ({
        // Signature over the REAL bundle: only the checksum can fail.
        sha256: createHash("sha256").update("tampered bytes").digest("hex"),
        signature: signMinisign(Buffer.from(c.bundle), seed, "timestamp:1"),
      }),
    });
    const run = spawnSync("bash", [SCRIPT], { env, encoding: "utf8" });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("checksum mismatch");
    expect(existsSync(join(ctx.installDir, "notees.mjs"))).toBe(false);
  });

  it("a manifest signature over different bytes refuses the install", () => {
    const { ctx, env } = makeManifestRelease({
      manifest: (c, seed) => ({
        sha256: createHash("sha256").update(c.bundle).digest("hex"),
        signature: signMinisign(Buffer.from("different bytes"), seed, "timestamp:1"),
      }),
    });
    const run = spawnSync("bash", [SCRIPT], { env, encoding: "utf8" });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("refusing to install");
    expect(existsSync(join(ctx.installDir, "notees.mjs"))).toBe(false);
  });
});
