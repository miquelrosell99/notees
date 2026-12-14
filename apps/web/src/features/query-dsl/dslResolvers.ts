/**
 * dslResolvers — the workspace-backed name resolvers the query DSL rides.
 *
 * The query language's compact text form (`class:Book prop:year:>2010`)
 * names classes, property schemas, and nodes by DISPLAY name; parsing needs
 * id resolvers bound to the live workspace. This module is the one register
 * every DSL surface shares (the palette's `?` query mode, the scripting
 * console, the query builder's deep-link seed — the colorGroups precedent),
 * so name resolution policy (case-insensitive exact title match) stays
 * single-sourced.
 */

import type { QueryLanguageResolvers, QuerySerializeResolvers } from "@notees/query";

import type { AnyClient } from "../../ui/app/clients.js";
import { titleOfNode } from "../../ui/dateDisplay.js";

/** Name → id resolvers for parsing DSL text against a workspace. */
export function parseResolversFor(client: AnyClient): QueryLanguageResolvers {
  return {
    resolveClass: (name) =>
      client
        .listClasses()
        .find((cls) => (titleOfNode(cls) || "").toLowerCase() === name.toLowerCase())?.id,
    resolvePropertySchema: (name) =>
      client
        .listPropertySchemas()
        .find((schema) => schema.name.toLowerCase() === name.toLowerCase())?.id,
    resolveNode: (name) => client.resolveNodeByName(name) ?? undefined,
  };
}

/** Id → name resolvers for the canonical DSL serialization. */
export function serializeResolversFor(client: AnyClient): QuerySerializeResolvers {
  return {
    resolveClassName: (id) => {
      const node = client.getNode(id);
      return node !== undefined ? titleOfNode(node) || undefined : undefined;
    },
    resolvePropertySchemaName: (id) =>
      client.listPropertySchemas().find((schema) => schema.id === id)?.name,
    resolveNodeName: (id) => {
      const node = client.getNode(id);
      return node !== undefined ? titleOfNode(node) || undefined : undefined;
    },
  };
}
