/**
 * The release index — the curated, channel-shaped update manifest written to
 * the orphan `releases` branch by the release workflow (`release-index.json`).
 * Clients read it via raw.githubusercontent.com (a read path decoupled from
 * the Actions platform and the Releases API ordering) and fall back to the
 * GitHub releases API only when the manifest is unreachable or invalid.
 */

export const RELEASE_INDEX_SCHEMA = 1;

export const RELEASE_INDEX_URL =
  "https://raw.githubusercontent.com/miquelrosell99/notees/releases/release-index.json";

export interface ReleaseEntry {
  /** Semantic version without the cli-v prefix ("4.7.12"). */
  version: string;
  /** The exact release tag ("cli-v4.7.12"). */
  tag: string;
  /** hex sha256 of the bundle (integrity vs corruption). */
  sha256: string;
  /** The full minisign signature file text (authenticity); null on legacy entries. */
  signature: string | null;
  /** Minimum node major (22). */
  minNode: number;
  /** Direct bundle download URL. */
  url: string;
}

export interface ReleaseIndex {
  schema: number;
  generatedAt: string;
  components: {
    cli: {
      stable: ReleaseEntry | null;
      nightly: ReleaseEntry | null;
    };
  };
}

export class ReleaseIndexError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReleaseIndexError";
  }
}

const STRING_KEYS = ["version", "tag", "sha256", "url"] as const;

function parseEntry(value: unknown, what: string): ReleaseEntry {
  if (typeof value !== "object" || value === null) throw new ReleaseIndexError(`${what} is not an object`);
  const entry = value as Record<string, unknown>;
  for (const key of STRING_KEYS) {
    if (typeof entry[key] !== "string" || (entry[key] as string).length === 0) {
      throw new ReleaseIndexError(`${what}.${key} is missing or not a string`);
    }
  }
  if (!/^\d+\.\d+\.\d+$/.test(entry.version as string)) {
    throw new ReleaseIndexError(`${what}.version is not X.Y.Z`);
  }
  if (!/^[0-9a-f]{64}$/i.test(entry.sha256 as string)) {
    throw new ReleaseIndexError(`${what}.sha256 is not a 64-char hex digest`);
  }
  const minNode = Number(entry.minNode);
  if (!Number.isInteger(minNode) || minNode < 12) throw new ReleaseIndexError(`${what}.minNode is invalid`);
  return {
    version: entry.version as string,
    tag: entry.tag as string,
    sha256: (entry.sha256 as string).toLowerCase(),
    signature: typeof entry.signature === "string" && entry.signature.length > 0 ? entry.signature : null,
    minNode,
    url: entry.url as string,
  };
}

/** Strict parse; throws ReleaseIndexError on any shape drift. */
export function parseReleaseIndex(text: string): ReleaseIndex {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ReleaseIndexError("not valid JSON");
  }
  if (typeof raw !== "object" || raw === null) throw new ReleaseIndexError("not an object");
  const root = raw as Record<string, unknown>;
  if (root.schema !== RELEASE_INDEX_SCHEMA) throw new ReleaseIndexError(`unsupported schema ${String(root.schema)}`);
  const components = root.components as Record<string, unknown> | undefined;
  const cli = components?.cli as Record<string, unknown> | undefined;
  return {
    schema: RELEASE_INDEX_SCHEMA,
    generatedAt: typeof root.generatedAt === "string" ? root.generatedAt : "",
    components: {
      cli: {
        stable: cli?.stable == null ? null : parseEntry(cli.stable, "components.cli.stable"),
        nightly: cli?.nightly == null ? null : parseEntry(cli.nightly, "components.cli.nightly"),
      },
    },
  };
}

/** Fetch + parse the manifest; returns null on ANY failure (caller falls back). */
export async function fetchReleaseIndex(fetchImpl: typeof fetch): Promise<ReleaseIndex | null> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4_000);
    let response: Response;
    try {
      response = await fetchImpl(RELEASE_INDEX_URL, { signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) return null;
    return parseReleaseIndex(await response.text());
  } catch {
    return null;
  }
}

/** `[major, minor, patch]` from "X.Y.Z"; null on any other shape. */
export function versionParts(version: string): [number, number, number] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  return match === null ? null : [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Strictly-greater semver comparison (build metadata not supported). */
export function isVersionGreater(a: string, b: string): boolean {
  const pa = versionParts(a);
  const pb = versionParts(b);
  if (pa === null || pb === null) return false;
  return pa[0] > pb[0] || (pa[0] === pb[0] && (pa[1] > pb[1] || (pa[1] === pb[1] && pa[2] > pb[2])));
}
