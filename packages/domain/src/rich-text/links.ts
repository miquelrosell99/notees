/**
 * Centralized external-href policy for semantic link marks and the Markdown
 * interchange codec. Renderers re-validate before assigning `href`, but
 * validation lives here so authoring, import, and render agree.
 */

export const MAX_EXTERNAL_HREF_LENGTH = 4096;

export type HrefValidationMode = "parse" | "author";

// eslint-disable-next-line no-control-regex
const UNSAFE_HREF_CHARS = /[\u0000-\u0020\u007f\\]/;

/**
 * Validate and normalize an external href. Returns the trimmed original href
 * (scheme/host casing, query, and fragment preserved — never silently
 * rewritten) or `null` when the href is not a safe `http:`, `https:`, or
 * `mailto:` URL. `parse` and `author` share one policy; the mode lets callers
 * distinguish literal-text fallback from refusing user input.
 */
export function normalizeExternalHref(
  input: string,
  _mode: HrefValidationMode = "parse",
): string | null {
  if (input.length > MAX_EXTERNAL_HREF_LENGTH) return null;
  const href = input.trim();
  if (href.length === 0 || UNSAFE_HREF_CHARS.test(href)) return null;

  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):(.+)$/s.exec(href);
  if (schemeMatch === null) return null;
  const scheme = schemeMatch[1]!.toLowerCase();
  const rest = schemeMatch[2]!;

  if (scheme === "http" || scheme === "https") {
    if (!rest.startsWith("//")) return null;
    const authority = rest.slice(2).split(/[/?#]/, 1)[0] ?? "";
    if (authority === "" || authority.endsWith(":") || authority.startsWith("@")) return null;
    try {
      const parsed = new URL(href);
      if (parsed.hostname === "") return null;
      return href;
    } catch {
      return null;
    }
  }

  if (scheme === "mailto") {
    const address = rest.split("?", 1)[0] ?? "";
    if (address === "" || /\s/.test(address) || address.startsWith("@")) return null;
    return href;
  }

  return null;
}
