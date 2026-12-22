/**
 * Type declarations for the zero-dependency workflow signer
 * (`sign-release.mjs`) — the .mjs stays plain ESM so the release workflow
 * runs it with a bare `node` (no tsx at release time). Keep in lockstep with
 * the implementation; test/release-sign.test.ts roundtrips it against
 * src/release-sign.ts.
 */
export function keynumForPubkey(rawPub: Uint8Array): Buffer;
export function rawPubkeyFromSeed(seedB64: string): Buffer;
export function signMinisign(fileBytes: Uint8Array, seedB64: string, trustedComment: string): string;
