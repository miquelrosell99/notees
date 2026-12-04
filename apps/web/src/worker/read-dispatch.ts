/**
 * The read dispatch — every read-only worker method, shared by the writer
 * (WorkerCore) and the read-replica worker (ReaderCore) so the two stores
 * can never drift on read semantics. The writer serves these while the
 * reader bootstraps (and as the fallback when no reader runs); the reader
 * serves them once converged.
 *
 * Two method sets:
 *
 *  - READ_METHODS — the cached-read surface: the main thread's read cache
 *    refreshes through `multiRead`, which refuses anything outside this set
 *    (a refresh batch must never become a write path). Every entry maps to
 *    an explicit stamp family in ReadRevisions.stampFor (the read-delta
 *    coverage test guards it).
 *  - RAW_READ_METHODS — uncached read RPCs (fresh-write guards, the
 *    full-page search, query runs, operation feeds). Served through the
 *    same dispatch; the main thread routes them per call site.
 */

import type { CompileOptions } from "@notees/query";
import type { WorkspaceFeature } from "@notees/protocol";

import { READ_UNCHANGED } from "../core/workspace-client/read-revisions.js";
import type { WorkspaceClient } from "../core/workspace-client/index.js";

/**
 * Read-only methods served through the main thread's read cache (the exact
 * `cachedRead` surface of WorkerClient). `multiRead` refuses anything else —
 * a batch refresh must never become a write path. Exported for the
 * read-delta coverage test: every entry must map to an explicit stamp
 * family in ReadRevisions.stampFor (not the global catch-all).
 */
export const READ_METHODS: ReadonlySet<string> = new Set([
  "getNode",
  "getNodeRaw",
  "getDisplayName",
  "effectiveClassColor",
  "effectiveClassIcon",
  "effectiveClassParentlessBlock",
  "getClassDisplayTemplate",
  "resolveEffectiveDisplayTemplate",
  "effectiveNodeIcon",
  "effectiveNodeColor",
  "getPage",
  "listPages",
  "listPageSummaries",
  "roots",
  "listTrashed",
  "listArchived",
  "listArchivedClasses",
  "listClasses",
  "classIcons",
  "effectiveClassIcons",
  "getClassParents",
  "getClassChildren",
  "getDirectClassChildren",
  "getClassMembers",
  "getClassMemberCount",
  "getClassBindings",
  "getRegistryBindings",
  "getEffectiveProperties",
  "getPropertyRowShells",
  "getPropertyReferences",
  "getCoverReferences",
  "getAssetInfo",
  "getAnnotationsForAsset",
  "listPropertySchemas",
  "getBlockTree",
  "search",
  "getSearchSnippet",
  "resolveNodeByName",
  "getChildren",
  "getBacklinks",
  "recentLinkTargets",
  "resolveAlias",
  "aliasNodesOf",
  "getLinkedReferences",
  "getReferences",
  "getReferenceCount",
  "getUnlinkedReferences",
  "getUnlinkedReferenceCount",
  "getForwardPaths",
  "getChildPages",
  "getBacklinkCount",
  "getChildPageCount",
  "isFeatureEnabled",
  "listFeatureRows",
  "getFeatureInstanceCount",
  "resolveExternalRef",
  "externalRefsOf",
  "externalRefsByPrefix",
]);

/**
 * Uncached read RPCs (raw `call()` sites on the main thread): the
 * full-page search's paginated/snippet reads, the fresh-write guards, query
 * runs, and the operation feeds. Read-only like READ_METHODS, but served
 * one call at a time, never through the read cache.
 */
export const RAW_READ_METHODS: ReadonlySet<string> = new Set([
  "searchPage",
  "getSearchSnippet",
  "fetchOperationsFor",
  "fetchNodeHistory",
  "runQueryAst",
  "runAggregateAst",
]);

/** True for every read-only method (either set). */
export function isReadMethod(method: string): boolean {
  return READ_METHODS.has(method) || RAW_READ_METHODS.has(method);
}

/**
 * Dispatch one read-only method against the client. Throws on anything
 * outside the two read sets — a dispatch that could reach a write is a
 * routing bug, never a silent pass-through.
 */
export async function dispatchRead(
  client: WorkspaceClient,
  method: string,
  args: unknown[],
): Promise<unknown> {
  switch (method) {
    case "getNode":
      return client.getNode(args[0] as string);
    case "getNodeRaw":
      return client.getNodeRaw(args[0] as string);
    case "getDisplayName":
      return client.getDisplayName(args[0] as string);
    case "effectiveClassColor":
      return client.effectiveClassColor(args[0] as string);
    case "effectiveClassIcon":
      return client.effectiveClassIcon(args[0] as string);
    case "effectiveClassParentlessBlock":
      return client.effectiveClassParentlessBlock(args[0] as string);
    case "getClassDisplayTemplate":
      return client.getClassDisplayTemplate(args[0] as string);
    case "resolveEffectiveDisplayTemplate":
      return client.resolveEffectiveDisplayTemplate(args[0] as string);
    case "effectiveNodeIcon":
      return client.effectiveNodeIcon(
        args[0] as {
          icon: string | null;
          classIds: string[];
          isClass: boolean;
          isEmbedded: boolean;
          parentId: string | null;
        },
      );
    case "effectiveNodeColor":
      return client.effectiveNodeColor(args[0] as { color: string | null; classIds: string[] });
    case "getPage":
      return client.getPage(args[0] as string);
    case "listPages":
      return client.listPages();
    case "listPageSummaries":
      return client.listPageSummaries();
    case "roots":
      return client.roots();
    case "listTrashed":
      return client.listTrashed();
    case "listArchived":
      return client.listArchived();
    case "listArchivedClasses":
      return client.listArchivedClasses();
    case "listClasses":
      return client.listClasses();
    case "classIcons":
      return client.classIcons();
    case "effectiveClassIcons":
      return client.effectiveClassIcons();
    case "getClassParents":
      return client.getClassParents(args[0] as string);
    case "getClassChildren":
      return client.getClassChildren(args[0] as string);
    case "getDirectClassChildren":
      return client.getDirectClassChildren(args[0] as string);
    case "getClassMembers":
      return client.getClassMembers(args[0] as string);
    case "getClassMemberCount":
      return client.getClassMemberCount(args[0] as string);
    case "getClassBindings":
      return client.getClassBindings(args[0] as string);
    case "getRegistryBindings":
      return client.getRegistryBindings(args[0] as string);
    case "getBlockTree":
      return client.getBlockTree(args[0] as string, args[1] as number | undefined);
    case "search":
      return client.search(args[0] as string, (args[1] as number | null | undefined) ?? undefined);
    case "searchPage":
      return client.searchPage(
        args[0] as string,
        args[1] as { limit?: number; cursor?: string | null } | null | undefined,
      );
    case "getSearchSnippet":
      return client.getSearchSnippet(
        args[0] as string,
        args[1] as string,
        args[2] as { maxTokens?: number; ellipsis?: string } | null | undefined,
      );
    case "resolveNodeByName":
      return client.resolveNodeByName(args[0] as string);
    case "fetchOperationsFor":
      return client.fetchOperationsFor(args[0] as string, args[1] as string);
    case "fetchNodeHistory":
      return client.fetchNodeHistory(args[0] as string);
    case "getBacklinks":
      return client.getBacklinks(args[0] as string);
    case "recentLinkTargets":
      return client.recentLinkTargets(args[0] as number);
    case "resolveAlias":
      return client.resolveAlias(args[0] as string);
    case "aliasNodesOf":
      return client.aliasNodesOf(args[0] as string);
    case "getLinkedReferences":
      return client.getLinkedReferences(args[0] as string);
    case "getReferences":
      return client.getReferences(args[0] as string);
    case "getReferenceCount":
      return client.getReferenceCount(args[0] as string);
    case "getUnlinkedReferences":
      return client.getUnlinkedReferences(args[0] as string);
    case "getUnlinkedReferenceCount":
      return client.getUnlinkedReferenceCount(args[0] as string);
    case "getForwardPaths":
      return client.getForwardPaths(args[0] as string, args[1] as number | undefined);
    case "getChildPages":
      return client.getChildPages(args[0] as string);
    case "getChildren":
      return client.getChildren(args[0] as string);
    case "runQueryAst":
      return client.runQueryAst(args[0], args[1] as CompileOptions | undefined);
    case "runAggregateAst":
      return client.runAggregateAst(args[0], args[1] as CompileOptions | undefined);
    case "getBacklinkCount":
      return client.getBacklinkCount(args[0] as string);
    case "getChildPageCount":
      return client.getChildPageCount(args[0] as string);
    case "isFeatureEnabled":
      return client.isFeatureEnabled(args[0] as WorkspaceFeature);
    case "listFeatureRows":
      return client.listFeatureRows();
    case "getFeatureInstanceCount":
      return client.getFeatureInstanceCount(args[0] as WorkspaceFeature);
    case "getEffectiveProperties":
      return client.getEffectiveProperties(args[0] as string);
    case "getPropertyRowShells":
      return client.getPropertyRowShells(args[0] as string);
    case "getPropertyReferences":
      return client.getPropertyReferences(args[0] as string);
    case "getCoverReferences":
      return client.getCoverReferences(args[0] as string);
    case "getAssetInfo":
      return client.getAssetInfo(args[0] as string);
    case "getAnnotationsForAsset":
      return client.getAnnotationsForAsset(args[0] as string);
    case "listPropertySchemas":
      return client.listPropertySchemas();
    case "resolveExternalRef":
      return client.resolveExternalRef(args[0] as string);
    case "externalRefsOf":
      return client.externalRefsOf(args[0] as string);
    case "externalRefsByPrefix":
      return client.externalRefsByPrefix(args[0] as string);
    default:
      throw new Error(`dispatchRead: "${method}" is not a read method`);
  }
}

/**
 * The read-serving half of a store worker: the multiRead batch protocol
 * with the served-stamp delta ledger. Both the writer (while it serves
 * reads) and the read-replica worker run one of these over their own
 * client; the ledger is per-store, so each side's READ_UNCHANGED answers
 * describe the store that actually served the key.
 */
export class ReadServer {
  /** Last-served stamp per cache key; bounded — over the cap everything re-serves once. */
  private readonly servedStamps = new Map<string, string>();

  constructor(private readonly client: WorkspaceClient) {}

  /**
   * Batched read for the main thread's cache refresh: N cache keys
   * (`JSON.stringify([method, args])`) resolved in ONE round-trip instead of
   * N awaited RPCs. Only READ_METHODS are accepted — a refresh batch must
   * never become a write path.
   *
   * Delta protocol (read-revisions.ts): each key carries a validity stamp
   * from the store's revision counters; a key whose stamp is unchanged since
   * the worker last served it gets the READ_UNCHANGED sentinel instead of
   * the value — at fleet scale the untouched bulk (11k property-row reads
   * and friends) dwarfs the changed few, and skipping their re-serialize +
   * structured clone is what makes a structural refresh milliseconds
   * instead of seconds. Stamps are conservative by construction: an
   * over-broad stamp re-serves, an under-broad one is a stale-data bug the
   * coverage test guards.
   */
  async multiRead(keys: string[]): Promise<unknown[]> {
    return Promise.all(
      keys.map(async (key) => {
        const [method, args] = JSON.parse(key) as [string, unknown[]];
        if (!READ_METHODS.has(method)) {
          throw new Error(`multiRead: "${method}" is not a read method`);
        }
        const stamp = this.client.readStamp(method, args);
        if (this.servedStamps.get(key) === stamp) return READ_UNCHANGED;
        const value = await dispatchRead(this.client, method, args);
        // The worker thread runs one multiRead to completion without
        // interleaving applies (message handlers are macrotasks), so the
        // stamp captured before the read still describes the value.
        this.noteServed(key, stamp);
        return value;
      }),
    );
  }

  /**
   * The write-through ack's proactive refresh: re-serve every served key
   * whose stamp moved (the multiRead delta walk, run for a just-applied
   * write). Returns the [key, value] pairs for the ack payload.
   */
  async refreshMovedKeys(): Promise<Array<[string, unknown]>> {
    const refreshed: Array<[string, unknown]> = [];
    for (const [key, served] of this.servedStamps) {
      const [readMethod, args] = JSON.parse(key) as [string, unknown[]];
      const stamp = this.client.readStamp(readMethod, args);
      if (stamp === served) continue;
      const value = await dispatchRead(this.client, readMethod, args);
      this.noteServed(key, stamp);
      refreshed.push([key, value]);
    }
    return refreshed;
  }

  private noteServed(key: string, stamp: string): void {
    if (this.servedStamps.size >= 100_000) this.servedStamps.clear();
    this.servedStamps.set(key, stamp);
  }
}
