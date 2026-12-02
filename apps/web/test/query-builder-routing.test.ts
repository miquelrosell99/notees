/**
 * Query-builder routing tests (law 9 — the routed builder owns its URL AND
 * its tab title): the /query-builder path mapping, the popstate handler's
 * setQueryBuilder seam (back/forward landings), and tabTitle's builder
 * branch. The page-level behavior (deep-link seeds, the run, the read-only
 * register) lives in query-builder-page.test.tsx.
 */

import { describe, expect, it, vi } from "vitest";

import {
  navFromPath,
  pathForQueryBuilder,
  popStateNavHandler,
  queryBuilderFromPath,
  tabTitle,
} from "../src/ui/app/routing.js";

describe("the query builder's path mapping (law 9)", () => {
  it("the builder owns its path", () => {
    expect(pathForQueryBuilder()).toBe("/query-builder");
    expect(queryBuilderFromPath("/query-builder")).toBe(true);
    expect(queryBuilderFromPath("/query-builder/")).toBe(true);
    expect(queryBuilderFromPath("/search")).toBe(false);
    expect(queryBuilderFromPath("/")).toBe(false);
  });

  it("the builder is a standalone surface, not a nav hub", () => {
    // Like /search: no sidebar key — the flag carries it, so navFromPath
    // stays null and the popstate seam below routes it.
    expect(navFromPath("/query-builder")).toBeNull();
  });

  it("the builder owns its tab title (law 9 — 'Query builder - Notees')", () => {
    const base = {
      clientPresent: true,
      selectedPageId: null,
      settingsSection: null,
      searchOpen: false,
      activeNav: "pages" as const,
      nodeName: "",
    };
    expect(tabTitle({ ...base, queryBuilder: true })).toBe("Query builder - Notees");
    // The hub register keeps its own title off the surface.
    expect(tabTitle(base)).toBe("Pages - Notees");
    // An open node still wins over the builder.
    expect(
      tabTitle({ ...base, queryBuilder: true, selectedPageId: "x", nodeName: "My page" }),
    ).toBe("My page - Notees");
    // A settings section still wins over the builder.
    expect(
      tabTitle({ ...base, queryBuilder: true, settingsSection: "appearance" as never }),
    ).not.toBe("Query builder - Notees");
  });
});

describe("popStateNavHandler's setQueryBuilder seam (back/forward)", () => {
  function makeHandler() {
    const setQueryBuilder = vi.fn();
    const setSearch = vi.fn();
    const setNode = vi.fn();
    const closeManager = vi.fn();
    const handler = popStateNavHandler({
      openManager: () => {},
      closeManager,
      setNav: () => {},
      setNode,
      setSettingsSection: () => {},
      setSearch,
      setQueryBuilder,
    });
    return { handler, setQueryBuilder, setSearch, setNode, closeManager };
  }

  it("a /query-builder landing raises the flag and clears the node + search", () => {
    const { handler, setQueryBuilder, setSearch, setNode, closeManager } = makeHandler();
    window.history.replaceState({}, "", "/query-builder");
    handler();
    expect(setQueryBuilder).toHaveBeenLastCalledWith(true);
    expect(setSearch).toHaveBeenLastCalledWith(false);
    expect(setNode).toHaveBeenLastCalledWith(null);
    expect(closeManager).toHaveBeenCalled();
  });

  it("the seed params ride the URL untouched (the page reads them on mount)", () => {
    const { handler, setQueryBuilder } = makeHandler();
    window.history.replaceState({}, "", "/query-builder?q=class%3ABook");
    handler();
    expect(setQueryBuilder).toHaveBeenLastCalledWith(true);
  });

  it("every other landing lowers the flag — hubs, search, nodes", () => {
    const { handler, setQueryBuilder } = makeHandler();

    window.history.replaceState({}, "", "/pages");
    handler();
    expect(setQueryBuilder).toHaveBeenLastCalledWith(false);

    window.history.replaceState({}, "", "/search");
    handler();
    expect(setQueryBuilder).toHaveBeenLastCalledWith(false);

    window.history.replaceState(
      {},
      "",
      "/0192f000-0000-7000-8000-0000000000a1",
    );
    handler();
    expect(setQueryBuilder).toHaveBeenLastCalledWith(false);
  });

  it("back/forward round trip: builder → hub → builder", () => {
    const { handler, setQueryBuilder } = makeHandler();
    window.history.replaceState({}, "", "/query-builder");
    handler();
    expect(setQueryBuilder).toHaveBeenLastCalledWith(true);
    window.history.replaceState({}, "", "/journal");
    handler();
    expect(setQueryBuilder).toHaveBeenLastCalledWith(false);
    // The Back landing re-raises it (the browser restores the builder URL).
    window.history.replaceState({}, "", "/query-builder");
    handler();
    expect(setQueryBuilder).toHaveBeenLastCalledWith(true);
  });
});