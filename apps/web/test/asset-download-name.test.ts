/**
 * Download-naming unit tests (assetDownloadName.ts): the saved filename is a
 * read-time derivation — citekey naming (with ordinals) when the caller
 * passes one, the original filename otherwise, the `<slug>-<hash8>.<ext>`
 * fallback when the original name is empty, and the shared extension
 * resolution (original name → mime table → bin).
 */

import { describe, expect, it } from "vitest";

import {
  assetDownloadName,
  assetFileExtension,
} from "../src/features/metadata/assetDownloadName.js";

const HASH = "a1b2c3d4".repeat(8);

describe("assetFileExtension", () => {
  it("prefers the original name's extension, lowercased", () => {
    expect(assetFileExtension("Paper.PDF", "application/octet-stream")).toBe("pdf");
  });

  it("falls back to the mime table, then bin", () => {
    expect(assetFileExtension("no-extension", "image/png")).toBe("png");
    expect(assetFileExtension("weird.name.", "application/x-unknown")).toBe("bin");
    expect(assetFileExtension("archive.tar.gz", "application/x-unknown")).toBe("gz");
  });
});

describe("assetDownloadName", () => {
  it("keeps the original filename (spaces included) outside citekey contexts", () => {
    expect(
      assetDownloadName({
        originalName: "Chapter 1 — scan.pdf",
        hash: HASH,
        mimeType: "application/pdf",
      }),
    ).toBe("Chapter 1 — scan.pdf");
  });

  it("strips path separators and control characters", () => {
    expect(
      assetDownloadName({
        originalName: "a/b\\c.pdf",
        hash: HASH,
        mimeType: "application/pdf",
      }),
    ).toBe("a-b-c.pdf");
  });

  it("names by citekey, with ordinals past the first file", () => {
    const base = { originalName: "paper.pdf", hash: HASH, mimeType: "application/pdf" };
    expect(assetDownloadName({ ...base, citekey: "doe2020", ordinal: 0 })).toBe("doe2020.pdf");
    expect(assetDownloadName({ ...base, citekey: "doe2020", ordinal: 1 })).toBe("doe2020-2.pdf");
    expect(assetDownloadName({ ...base, citekey: "doe2020", ordinal: 2 })).toBe("doe2020-3.pdf");
  });

  it("the citekey download keeps the file's own extension", () => {
    expect(
      assetDownloadName({
        originalName: "supplement.epub",
        hash: HASH,
        mimeType: "application/epub+zip",
        citekey: "doe2020",
      }),
    ).toBe("doe2020.epub");
  });

  it("an empty citekey answers original-name naming", () => {
    expect(
      assetDownloadName({
        originalName: "paper.pdf",
        hash: HASH,
        mimeType: "application/pdf",
        citekey: "",
      }),
    ).toBe("paper.pdf");
  });

  it("falls back to <slug>-<hash8>.<ext> when the original name is empty", () => {
    expect(
      assetDownloadName({
        originalName: "",
        hash: HASH,
        mimeType: "image/png",
        fallbackSlug: "hero-shot",
      }),
    ).toBe("hero-shot-a1b2c3d4.png");
  });

  it("drops the slug when there is none", () => {
    expect(
      assetDownloadName({ originalName: "", hash: HASH, mimeType: "application/pdf" }),
    ).toBe("a1b2c3d4.pdf");
  });
});
