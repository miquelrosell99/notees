/**
 * useGraphTopology — the topology layer: loads the workspace (or
 * neighborhood) topology from the store, reloads it debounced on store
 * events, and bails on an unchanged shape. Owns the collection scope rollup
 * (the blocks-never-render law at scope time).
 *
 * Bails on an unchanged topology (signature over the node-id set and the
 * edge list): every store event fans in here, and a new topology object
 * with the same shape would still re-run the GL lifecycle effect —
 * tearing the renderer down and reheating the physics for nothing (the
 * blank-flash/jank fix, "Obsidian is snappy, ours goes blank from time to
 * time").
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { GraphTopology } from "@notees/store";

import type { AnyClient, NodeCollectionItem } from "../types.js";
import { rollupGraphScope } from "./filter.js";

export interface GraphTopologyInput {
  client: AnyClient;
  /** Neighborhood scope (the right-rail local-graph card). */
  anchorId: string | undefined;
  depth: number | undefined;
  /** Collection scope (the registry mode) — absent = the full workspace map. */
  items: NodeCollectionItem[] | undefined;
}

export function useGraphTopology({
  client,
  anchorId,
  depth,
  items,
}: GraphTopologyInput): { topology: GraphTopology | null; scope: Set<string> | undefined } {
  const [topology, setTopology] = useState<GraphTopology | null>(null);

  // The collection scope: the item ids roll up to the graph node set (the
  // blocks-never-render law — a block item maps to the page holding it);
  // absent items = the full workspace map (the graph route) or the local
  // neighborhood (the local prop).
  const scope = useMemo(
    () =>
      items !== undefined
        ? rollupGraphScope(client, items.map((item) => item.node.id))
        : undefined,
    [client, items],
  );

  const topologySigRef = useRef<string | null>(null);
  const reload = useCallback(async () => {
    const result =
      anchorId !== undefined
        ? client.graphTopology({ anchor: anchorId, depth: depth ?? 2 })
        : client.graphTopology();
    const next = await Promise.resolve(result);
    let sig = `${next.nodes.length}:`;
    for (const node of next.nodes) sig += node.id;
    sig += "|";
    for (const edge of next.edges) sig += `${edge.source}>${edge.target}:${edge.kind};`;
    if (sig === topologySigRef.current) return;
    topologySigRef.current = sig;
    setTopology(next);
  }, [client, anchorId, depth]);

  useEffect(() => {
    void reload();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = client.subscribe(() => {
      clearTimeout(timer);
      timer = setTimeout(() => void reload(), 600);
    });
    return () => {
      clearTimeout(timer);
      unsubscribe();
    };
  }, [client, reload]);

  return { topology, scope };
}
