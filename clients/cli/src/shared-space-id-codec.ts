import { SYSTEM_CLASS_UUIDS, SYSTEM_PROPERTY_UUIDS } from "@notees/domain";
import type { Envelope } from "@notees/protocol";
import type { SharedSpaceMirrorScope } from "@notees/sync";

const aliases = new Map<string, string>();
const originals = new Map<string, string>();

for (const id of [...Object.values(SYSTEM_CLASS_UUIDS), ...Object.values(SYSTEM_PROPERTY_UUIDS)]) {
  const parts = id.split("-");
  if (parts.length !== 5 || parts[2]?.length !== 4) continue;
  const alias = [
    ...parts.slice(0, 2),
    `4${parts[2].slice(1)}`,
    `8${parts[3]!.slice(1)}`,
    parts[4],
  ].join("-");
  aliases.set(id, alias);
  originals.set(alias, id);
}

function map(value: unknown, ids: ReadonlyMap<string, string>): unknown {
  if (typeof value === "string") return ids.get(value) ?? value;
  if (Array.isArray(value)) return value.map((entry) => map(entry, ids));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, map(entry, ids)]));
}

export class SharedSpaceIdCodec {
  encode<T>(value: T): T {
    return map(value, aliases) as T;
  }

  decode<T>(value: T): T {
    return map(value, originals) as T;
  }

  encodeEnvelope(envelope: Envelope): Envelope {
    return this.encode(envelope);
  }

  decodeEnvelope(envelope: Envelope): Envelope {
    return this.decode(envelope);
  }

  encodeScope(scope: SharedSpaceMirrorScope): SharedSpaceMirrorScope {
    return this.encode(scope);
  }
}
