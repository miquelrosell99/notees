/**
 * The provider HTTP seam — ONE outbound GET with the AbortController
 * timeout. Throws 502 resolver_unavailable on timeout/network failure; the
 * CALLER maps the response status (404 → not resolved, other errors → 502).
 * Every adapter rides this seam, so the timeout + error contract is one
 * implementation.
 */

import { AppError } from "../errors.js";

export async function fetchProvider(
  url: string,
  timeoutMs: number,
  headers: Record<string, string> = {},
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { signal: controller.signal, headers });
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new AppError(502, "resolver_unavailable", `metadata provider timed out (${url})`);
    }
    throw new AppError(
      502,
      "resolver_unavailable",
      `metadata provider unreachable (${error instanceof Error ? error.message : String(error)})`,
    );
  } finally {
    clearTimeout(timer);
  }
}

export function providerError(provider: string, status: number): AppError {
  return new AppError(502, "resolver_unavailable", `${provider} answered ${status}`);
}
