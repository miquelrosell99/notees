import { ApiClient } from "./client.js";
import { defaultStatePath, serverState } from "./state.js";

/** Prefer the stored account session token when one exists for this server (user-custody routes). */
export function accountSessionClient(
  client: ApiClient,
  statePath?: string,
  stateKey?: string,
  fetchImpl: typeof fetch = fetch,
): ApiClient {
  const sessionToken = serverState(statePath ?? defaultStatePath(), stateKey ?? client.server).credential?.sessionToken;
  return sessionToken === undefined
    ? client
    : new ApiClient({ server: client.server, apiKey: sessionToken, fetchImpl });
}
