/**
 * The metadata resolver route (GET /api/resolve?doi=|?isbn=|?arxiv=) —
 * source-library slices 3–6 task 3. fetch is stubbed globally per test (the
 * repo's web-test idiom); the providers never see a real network here. The
 * tests pin: the exact unified record shape, the error mapping (404 / 502 /
 * timeout), the sources-settings pref gate (403), the 24 h cache (one fetch
 * for two calls), the exactly-one-identifier guard (400), and that the
 * pre-existing ?name= mode still works alongside the metadata branch.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  closeTestServer,
  ingest,
  makeTestServer,
  testEnvelope,
  type TestServer,
} from "./helpers";

let server: TestServer | null = null;

function api(method: string, url: string) {
  return server!.app.inject({ method: method as "GET", url, headers: server!.authHeaders });
}

/** A fetch stub routing by URL prefix to a handler returning a Response. */
function stubFetch(routes: Record<string, (url: string, init?: RequestInit) => Promise<Response> | Response>) {
  const mock = vi.fn(async (url: string, init?: RequestInit) => {
    for (const [prefix, handler] of Object.entries(routes)) {
      if (url.startsWith(prefix)) return handler(url, init);
    }
    return new Response(`unexpected url: ${url}`, { status: 500 });
  });
  vi.stubGlobal("fetch", mock);
  return mock;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const CROSSREF_JOURNAL_WORK = {
  DOI: "10.1000/xyz123",
  type: "journal-article",
  title: ["The Test Article"],
  author: [
    { family: "Curie", given: "Marie" },
    { family: "Lovelace", given: "Ada" },
  ],
  "container-title": ["Journal of Testing"],
  volume: "7",
  issue: "2",
  page: "123-145",
  ISSN: ["1234-5678"],
  publisher: "Test Press",
  URL: "https://doi.org/10.1000/xyz123",
  issued: { "date-parts": [[2023, 4, 1]] },
};

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("fetch called without a per-test stub", { status: 500 })),
  );
});

afterEach(async () => {
  vi.unstubAllGlobals();
  if (server !== null) {
    await closeTestServer(server);
    server = null;
  }
});

describe("GET /api/resolve — metadata branch", () => {
  it("Crossref journal-article maps to the exact unified record", async () => {
    server = await makeTestServer();
    const fetchMock = stubFetch({
      "https://api.crossref.org/works/": () => jsonResponse({ message: CROSSREF_JOURNAL_WORK }),
      // The Unpaywall enrichment rides every DOI-carrying resolve: no open-
      // access location here, so the record answers WITHOUT a pdf block.
      "https://api.unpaywall.org/v2/": () => jsonResponse({ best_oa_location: null }),
    });

    const res = await api("GET", "/api/resolve?doi=10.1000/xyz123");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      classKey: "journal_article",
      title: "The Test Article",
      authors: ["Curie, Marie", "Lovelace, Ada"],
      editors: [],
      // Only the class's OWN bindings survive — publisher rides the source
      // base (not in SYSTEM_SOURCE_CLASS_BINDINGS) and must NOT appear.
      fields: {
        issn: "1234-5678",
        issue: "2",
        pages: "123-145",
        publicationTitle: "Journal of Testing",
        volume: "7",
      },
      doi: "10.1000/xyz123",
      url: "https://doi.org/10.1000/xyz123",
      year: 2023,
      // The task-4 record amendment: publisher is a TOP-LEVEL record field
      // (Crossref `publisher`), never a `fields` entry — it rides the source
      // base, not the class's own bindings.
      publisher: "Test Press",
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]![0]).toBe("https://api.crossref.org/works/10.1000%2Fxyz123");
    // The enrichment asks Unpaywall about the DOI alone, with the generic
    // contact constant — no workspace content rides along. (The `@` travels
    // literal in the query string — legal and unparsed by the stub.)
    expect(fetchMock.mock.calls[1]![0]).toBe(
      "https://api.unpaywall.org/v2/10.1000%2Fxyz123?email=notees-resolver@notees.local",
    );
  });

  it("XML entities in Crossref text decode at the record funnel (&amp; in the journal name, author given names)", async () => {
    server = await makeTestServer();
    stubFetch({
      "https://api.crossref.org/works/": () =>
        jsonResponse({
          message: {
            ...CROSSREF_JOURNAL_WORK,
            author: [{ family: "Fish", given: "Amy &amp; Brook" }],
            "container-title": ["Journal of Testing &amp; Practice"],
          },
        }),
      "https://api.unpaywall.org/v2/": () => jsonResponse({ best_oa_location: null }),
    });

    const res = await api("GET", "/api/resolve?doi=10.1000/xyz123");
    expect(res.statusCode).toBe(200);
    const record = res.json() as { authors: string[]; fields: Record<string, string> };
    expect(record.authors).toEqual(["Fish, Amy & Brook"]);
    expect(record.fields["publicationTitle"]).toBe("Journal of Testing & Practice");
  });

  it("an Unpaywall open-access location adds pdf:{url} to the record", async () => {
    server = await makeTestServer();
    stubFetch({
      "https://api.crossref.org/works/": () => jsonResponse({ message: CROSSREF_JOURNAL_WORK }),
      "https://api.unpaywall.org/v2/": () =>
        jsonResponse({
          best_oa_location: { url_for_pdf: "https://oa.example.org/paper.pdf", url: "https://oa.example.org/paper" },
        }),
    });

    const res = await api("GET", "/api/resolve?doi=10.1000/xyz123");
    expect(res.statusCode).toBe(200);
    expect(res.json().pdf).toEqual({ url: "https://oa.example.org/paper.pdf" });
  });

  it("an Unpaywall failure NEVER fails the resolve (no pdf block, still 200)", async () => {
    server = await makeTestServer();
    stubFetch({
      "https://api.crossref.org/works/": () => jsonResponse({ message: CROSSREF_JOURNAL_WORK }),
      "https://api.unpaywall.org/v2/": () => new Response("boom", { status: 500 }),
    });

    const res = await api("GET", "/api/resolve?doi=10.1000/xyz123");
    expect(res.statusCode).toBe(200);
    expect(res.json().pdf).toBeUndefined();
  });

  it("a DOI unknown to Crossref AND doi.org answers 404 not_found", async () => {
    server = await makeTestServer();
    const fetchMock = stubFetch({
      "https://api.crossref.org/works/": () =>
        new Response("not found", { status: 404 }),
      // Crossref's 404 delegates to doi.org content negotiation — an
      // unknown DOI 404s there too.
      "https://doi.org/": () => new Response("not found", { status: 404 }),
    });

    const res = await api("GET", "/api/resolve?doi=10.9999/nothing");
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe("not_found");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]![0]).toBe("https://api.crossref.org/works/10.9999%2Fnothing");
    expect(fetchMock.mock.calls[1]![0]).toBe("https://doi.org/10.9999%2Fnothing");
  });

  it("a Crossref 404 falls back to doi.org content negotiation (mEDRA journal article)", async () => {
    server = await makeTestServer();
    const fetchMock = stubFetch({
      // The mEDRA case: a VALID doi.org DOI Crossref has never heard of.
      "https://api.crossref.org/works/": () => new Response("not found", { status: 404 }),
      "https://doi.org/": (_url, init) => {
        expect(init?.headers).toMatchObject({ Accept: "application/vnd.citationstyles.csl+json" });
        return jsonResponse({
          type: "article-journal",
          title: "The Fallback Article",
          author: [
            { family: "Almarghlani", given: "A." },
            { family: "Kutbi", given: "A." },
          ],
          "container-title": "European Review for Medical and Pharmacological Sciences",
          volume: "30",
          issue: "2",
          page: "53-61",
          // CSL joins multiple ISSNs into ONE comma-joined string.
          ISSN: "1128-3602, 2284-0729",
          DOI: "10.26355/eurrev_202602_37687",
          URL: "https://doi.org/10.26355/eurrev_202602_37687",
          issued: { "date-parts": [[2026, 2]] },
          publisher: "Verduci Editore s.r.l.",
          "publisher-place": "IT",
        });
      },
      "https://api.unpaywall.org/v2/": () => jsonResponse({ best_oa_location: null }),
    });

    const res = await api("GET", "/api/resolve?doi=10.26355/eurrev_202602_37687");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      classKey: "journal_article",
      title: "The Fallback Article",
      authors: ["Almarghlani, A.", "Kutbi, A."],
      editors: [],
      fields: {
        // The comma-joined CSL ISSN string splits to ONE value.
        issn: "1128-3602",
        issue: "2",
        pages: "53-61",
        // CSL publisher-place → the class's place binding.
        place: "IT",
        publicationTitle: "European Review for Medical and Pharmacological Sciences",
        volume: "30",
      },
      doi: "10.26355/eurrev_202602_37687",
      url: "https://doi.org/10.26355/eurrev_202602_37687",
      year: 2026,
      publisher: "Verduci Editore s.r.l.",
    });
    // Crossref → doi.org → Unpaywall, in that order.
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("a CSL book maps to the book class (fallback type bridge)", async () => {
    server = await makeTestServer();
    stubFetch({
      "https://api.crossref.org/works/": () => new Response("not found", { status: 404 }),
      "https://doi.org/": () =>
        jsonResponse({
          type: "book",
          title: "The Fallback Book",
          author: [{ family: "Curie", given: "Marie" }],
          issued: { "date-parts": [[1903]] },
          publisher: "Fallback Press",
        }),
    });

    const res = await api("GET", "/api/resolve?doi=10.9999/fallback-book");
    expect(res.statusCode).toBe(200);
    expect(res.json().classKey).toBe("book");
  });

  it("a fallback provider failure answers 502 resolver_unavailable (Crossref's 404 already delegated)", async () => {
    server = await makeTestServer();
    stubFetch({
      "https://api.crossref.org/works/": () => new Response("not found", { status: 404 }),
      "https://doi.org/": () => new Response("boom", { status: 500 }),
    });

    const res = await api("GET", "/api/resolve?doi=10.26355/eurrev_202602_37687");
    expect(res.statusCode).toBe(502);
    expect(res.json().error.code).toBe("resolver_unavailable");
  });

  it("a fallback-resolved record caches like any other (no second fetch)", async () => {
    server = await makeTestServer();
    const fetchMock = stubFetch({
      "https://api.crossref.org/works/": () => new Response("not found", { status: 404 }),
      "https://doi.org/": () =>
        jsonResponse({
          type: "article-journal",
          title: "The Fallback Article",
          author: [{ family: "Almarghlani", given: "A." }],
          DOI: "10.26355/eurrev_202602_37687",
          issued: { "date-parts": [[2026, 2]] },
        }),
      "https://api.unpaywall.org/v2/": () => jsonResponse({ best_oa_location: null }),
    });

    const first = await api("GET", "/api/resolve?doi=10.26355/eurrev_202602_37687");
    const second = await api("GET", "/api/resolve?doi=10.26355/eurrev_202602_37687");
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual(first.json());
    // Three fetches for the first resolve (Crossref 404 + doi.org +
    // Unpaywall), ZERO more for the cached second.
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("a provider 500 answers 502 resolver_unavailable", async () => {
    server = await makeTestServer();
    stubFetch({
      "https://api.crossref.org/works/": () => new Response("boom", { status: 500 }),
    });

    const res = await api("GET", "/api/resolve?doi=10.1000/xyz123");
    expect(res.statusCode).toBe(502);
    expect(res.json().error.code).toBe("resolver_unavailable");
  });

  it("a provider timeout answers 502 resolver_unavailable", async () => {
    server = await makeTestServer({ resolverTimeoutMs: 50 });
    // A hanging provider: the request never settles unless aborted.
    stubFetch({
      "https://api.crossref.org/works/": (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init!.signal!.addEventListener("abort", () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          });
        }),
    });

    const res = await api("GET", "/api/resolve?doi=10.1000/xyz123");
    expect(res.statusCode).toBe(502);
    expect(res.json().error.code).toBe("resolver_unavailable");
  });

  it("the sources settings hard-off answers 403 resolver_disabled (and never fetches)", async () => {
    server = await makeTestServer();
    const fetchMock = vi.fn(async () => new Response("must not be called", { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);
    // The toggle is log state: a workspace.feature.set on the default
    // workspace (the web settings UI owns the same write in task 5).
    await ingest(server, [
      testEnvelope({
        workspaceId: server.ctx.defaultWorkspace,
        opType: "workspace.feature.set",
        payload: { feature: "sources", enabled: true, settings: { resolverEnabled: false } },
      }),
    ]);

    const res = await api("GET", "/api/resolve?doi=10.1000/xyz123");
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe("resolver_disabled");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("the absent settings row defaults ON", async () => {
    server = await makeTestServer();
    stubFetch({
      "https://api.crossref.org/works/": () => jsonResponse({ message: CROSSREF_JOURNAL_WORK }),
    });

    const res = await api("GET", "/api/resolve?doi=10.1000/xyz123");
    expect(res.statusCode).toBe(200);
    expect(res.json().classKey).toBe("journal_article");
  });

  it("the cache serves the second call without a second fetch (normalized key)", async () => {
    server = await makeTestServer();
    const fetchMock = stubFetch({
      "https://api.crossref.org/works/": () => jsonResponse({ message: CROSSREF_JOURNAL_WORK }),
      "https://api.unpaywall.org/v2/": () => jsonResponse({ best_oa_location: null }),
    });

    const first = await api("GET", "/api/resolve?doi=10.1000/xyz123");
    // Case-folded + a doi.org paste: the SAME normalized identifier.
    const second = await api("GET", "/api/resolve?doi=https%3A%2F%2Fdoi.org%2F10.1000%2FXYZ123");
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual(first.json());
    // Two fetches for the first resolve (Crossref + Unpaywall), ZERO more
    // for the cached second.
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("PubMed esummary resolves a PMID (supplement issue, DOI from articleids, OA pdf)", async () => {
    server = await makeTestServer();
    const fetchMock = stubFetch({
      "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi": () =>
        jsonResponse({
          result: {
            uids: ["25495683"],
            "25495683": {
              uid: "25495683",
              title: "Peri-implant health and disease. A systematic review of current epidemiology",
              authors: [{ name: "Derks J" }, { name: "Tomasi C" }],
              fulljournalname: "Journal of Clinical Periodontology",
              source: "J Clin Periodontol",
              pubdate: "2015",
              volume: "42",
              issue: "Suppl 16",
              pages: "S158-S171",
              articleids: [
                { idtype: "pubmed", value: "25495683" },
                { idtype: "doi", value: "10.1111/jcpe.12321" },
                { idtype: "pmc", value: "PMC4321079" },
              ],
            },
          },
        }),
      "https://api.unpaywall.org/v2/": () =>
        jsonResponse({
          best_oa_location: { url_for_pdf: "https://oa.example.org/review.pdf" },
        }),
    });

    const res = await api("GET", "/api/resolve?pmid=25495683");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      classKey: "journal_article",
      title: "Peri-implant health and disease. A systematic review of current epidemiology",
      // "Derks J" inverts to the creator family format.
      authors: ["Derks, J", "Tomasi, C"],
      editors: [],
      fields: {
        publicationTitle: "Journal of Clinical Periodontology",
        volume: "42",
        issue: "Suppl 16",
        pages: "S158-S171",
      },
      doi: "10.1111/jcpe.12321",
      pmid: "25495683",
      pmcid: "PMC4321079",
      url: "https://pubmed.ncbi.nlm.nih.gov/25495683/",
      year: 2015,
      pdf: { url: "https://oa.example.org/review.pdf" },
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]![0]).toContain("db=pubmed&id=25495683");
    expect(fetchMock.mock.calls[0]![0]).toContain("retmode=json");
  });

  it("PubMed esummary without a pmc articleid resolves with no pmcid key", async () => {
    server = await makeTestServer();
    stubFetch({
      "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi": () =>
        jsonResponse({
          result: {
            uids: ["25495683"],
            "25495683": {
              uid: "25495683",
              title: "A review without a PMC deposit",
              fulljournalname: "Journal of Clinical Periodontology",
              pubdate: "2015",
              articleids: [{ idtype: "pubmed", value: "25495683" }],
            },
          },
        }),
    });

    const res = await api("GET", "/api/resolve?pmid=25495683");
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.pmid).toBe("25495683");
    expect("pmcid" in body).toBe(false);
  });

  it("an unknown PMID answers 404 not_found", async () => {
    server = await makeTestServer();
    stubFetch({
      // NCBI answers a 200 with NO entry for the id — the provider miss.
      "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi": () =>
        jsonResponse({ result: { uids: [] } }),
    });

    const res = await api("GET", "/api/resolve?pmid=25495683");
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe("not_found");
  });

  it("ADS bibcode: the operator key is not a user (401); a user without a token gets 422; a token resolves with the Authorization header", async () => {
    server = await makeTestServer();
    const fetchMock = stubFetch({
      "https://api.adsabs.harvard.edu/v1/search/query": () =>
        jsonResponse({
          response: {
            docs: [
              {
                title: ["Cosmic Test Results"],
                author: ["Curie, M.", "Lovelace, A."],
                pub_raw: "The Astrophysical Journal",
                year: "2023",
                volume: "7",
                page: ["123-145"],
                doi: ["10.1000/astro.1"],
              },
            ],
          },
        }),
      "https://api.unpaywall.org/v2/": () => jsonResponse({ best_oa_location: null }),
    });

    // The operator key carries no ADS credential and no user prefs to read
    // (the unwrapped-blob arm died with the E2EE-only removal) — the honest
    // answer is the 422, before any upstream fetch.
    const operator = await api("GET", "/api/resolve?ads=2023ApJ...7..123C");
    expect(operator.statusCode).toBe(422);

    // A user principal without a prefs token: an honest 422, no fetch.
    const { hashPassword } = await import("../src/auth.js");
    const user = server.ctx.auth.createUser({
      email: "astro@example.com",
      passwordHash: await hashPassword("astro-password-1"),
    });
    const session = server.ctx.auth.createSession(user.id).token;
    const userHeaders = { authorization: `Bearer ${session}` };
    const noToken = await server.app.inject({
      method: "GET",
      url: "/api/resolve?ads=2023ApJ...7..123C",
      headers: userHeaders,
    });
    expect(noToken.statusCode).toBe(422);
    expect(noToken.json().error.code).toBe("validation_failed");
    expect(noToken.json().error.message).toContain("ADS API token");

    // The user keeps their token in the WRAPPED prefs blob (opaque to the
    // server since the E2EE-only removal) — the ADS credential for the
    // lookup rides the explicit x-ads-api-token header, the only surviving
    // surface (the unwrapped-blob read arm is retired).
    const put = await server.app.inject({
      method: "PUT",
      url: "/api/me/prefs",
      headers: { "content-type": "application/json", ...userHeaders },
      payload: {
        blob: "b64u-wrapped-opaque-blob-the-server-never-reads",
      },
    });
    expect(put.statusCode).toBe(200);

    // …and the lookup resolves, the token riding the explicit header.
    const res = await server.app.inject({
      method: "GET",
      url: "/api/resolve?ads=2023ApJ...7..123C",
      headers: { ...userHeaders, "x-ads-api-token": "ads-token-abc" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      classKey: "journal_article",
      title: "Cosmic Test Results",
      authors: ["Curie, M.", "Lovelace, A."],
      editors: [],
      fields: {
        publicationTitle: "The Astrophysical Journal",
        volume: "7",
        pages: "123-145",
      },
      doi: "10.1000/astro.1",
      url: "https://ui.adsabs.harvard.edu/abs/2023APJ...7..123C",
      year: 2023,
    });
    const adsCalls = fetchMock.mock.calls.filter((call) =>
      String(call[0]).startsWith("https://api.adsabs.harvard.edu/"),
    );
    expect(adsCalls).toHaveLength(1);
    expect((adsCalls[0]![1] as RequestInit).headers).toEqual({
      Authorization: "Bearer ads-token-abc",
    });
  });

  it("OpenLibrary ISBN resolves a book (one author fetch, binding-filtered fields)", async () => {
    server = await makeTestServer();
    const fetchMock = stubFetch({
      "https://openlibrary.org/isbn/": () =>
        jsonResponse({
          title: "A Wizard of Earthsea",
          publish_date: "April 3 2019",
          publishers: ["Penguin"],
          publish_places: [{ name: "London" }],
          number_of_pages: 304,
          isbn_13: ["9780143127741"],
          authors: [{ key: "/authors/OL7353617A" }, { key: "/authors/OL9999999A" }],
        }),
      "https://openlibrary.org/authors/OL7353617A.json": () =>
        jsonResponse({ name: "Ursula K. Le Guin" }),
    });

    // Hyphens in the pasted ISBN normalize away.
    const res = await api("GET", "/api/resolve?isbn=978-0-14-312774-1");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      classKey: "book",
      title: "A Wizard of Earthsea",
      // One extra fetch only (the egress budget): the FIRST author resolves,
      // the second key is not fetched. The name inversion is the documented
      // last-space best-effort ("Le Guin" is unrecoverable from a full name).
      authors: ["Guin, Ursula K. Le"],
      editors: [],
      fields: {
        numPages: "304",
        place: "London",
      },
      isbn: "9780143127741",
      url: "https://openlibrary.org/isbn/9780143127741",
      year: 2019,
      publisher: "Penguin",
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("arXiv resolves a preprint from the Atom feed (DOM-less parse)", async () => {
    server = await makeTestServer();
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <entry>
    <id>http://arxiv.org/abs/2401.00001v1</id>
    <updated>2024-01-02T00:00:00Z</updated>
    <published>2024-01-02T00:00:00Z</published>
    <title>  Attention Is All\n     You Need, Again  </title>
    <summary>We show that &amp; transformers still work.</summary>
    <author><name>Marie Curie</name></author>
    <author><name>Ada Lovelace</name></author>
    <arxiv:doi>10.48550/arXiv.2401.00001</arxiv:doi>
  </entry>
</feed>`;
    stubFetch({
      "http://export.arxiv.org/api/query": () =>
        new Response(xml, { status: 200, headers: { "content-type": "application/atom+xml" } }),
    });

    const res = await api("GET", "/api/resolve?arxiv=2401.00001");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      classKey: "preprint",
      title: "Attention Is All You Need, Again",
      authors: ["Curie, Marie", "Lovelace, Ada"],
      editors: [],
      fields: {
        abstract: "We show that & transformers still work.",
        repository: "arXiv",
      },
      doi: "10.48550/arXiv.2401.00001",
      url: "http://arxiv.org/abs/2401.00001v1",
      year: 2024,
    });
  });

  it("requires exactly one identifier (two → 400, none → the name-mode 422)", async () => {
    server = await makeTestServer();
    const fetchMock = vi.fn(async () => new Response("must not be called", { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);

    const both = await api("GET", "/api/resolve?doi=10.1%2Fx&isbn=123");
    expect(both.statusCode).toBe(400);
    expect(both.json().error.code).toBe("validation_failed");

    const neither = await api("GET", "/api/resolve");
    expect(neither.statusCode).toBe(422);

    const neitherFiltered = await api("GET", "/api/resolve?doi=&isbn=");
    expect(neitherFiltered.statusCode).toBe(422);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("the name→id mode still works alongside the metadata branch", async () => {
    server = await makeTestServer();
    // seed through the relay (object API retired).
    const objectId = crypto.randomUUID();
    const created = await server.app.inject({
      method: "POST",
      url: "/api/relay/v2/batch",
      headers: { "content-type": "application/json", ...server.authHeaders },
      payload: {
        envelopes: [
          testEnvelope({
            workspaceId: server.ctx.defaultWorkspace,
            opType: "object.create",
            payload: { objectId, isEmbedded: false, contentAst: [{ type: "text", text: "Dune" }] },
          }),
        ],
      },
    });
    expect(created.statusCode).toBe(200);

    // The name→id arm is RETIRED with the E2EE-only removal — content reads
    // are client-side over the local derived store; the route answers 404
    // unconditionally (the metadata branch above is untouched).
    const resolved = await api("GET", "/api/resolve?name=Dune");
    expect(resolved.statusCode).toBe(404);
    expect(resolved.json().error.message).toContain("content reads are client-side");
  });

  it("name→id resolve is retired — a long title answers the same unconditional 404 (no 422, no read)", async () => {
    server = await makeTestServer();
    const objectId = crypto.randomUUID();
    const longTitle = "Quote ".repeat(120).trim();
    expect(longTitle.length).toBeGreaterThan(512);
    const created = await ingest(server, [
      testEnvelope({
        workspaceId: server.ctx.defaultWorkspace,
        opType: "object.create",
        payload: { objectId, isEmbedded: false, contentAst: [{ type: "text", text: longTitle }] },
      }),
    ]);
    expect(created.statusCode).toBe(200);

    const resolved = await api("GET", `/api/resolve?name=${encodeURIComponent(longTitle)}`);
    expect(resolved.statusCode).toBe(404);

    const missing = await api("GET", `/api/resolve?name=${encodeURIComponent(`${longTitle} missing`)}`);
    expect(missing.statusCode).toBe(404);
  });
});
