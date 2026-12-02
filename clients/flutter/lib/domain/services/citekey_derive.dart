/// Derived citekeys — the cutover authority model, a 1:1 port of the
/// monorepo's `packages/domain/src/citekey-derive.ts` (SCHEMA.md "Citations —
/// citekey authority"; the golden vectors at
/// `packages/domain/fixtures/sources/citekey-derive.json` pin
/// `test/citekey_vectors_test.dart` and the TypeScript reference suite to
/// the same bytes).
///
/// An UNPINNED citekey is COMPUTED ON READ from the node's current metadata
/// (the dual-track entry), the workspace pattern, and the library's
/// collision order; a PINNED citekey is the authored override (the reserved
/// `pinned: true` per-value metadata) and reserves its key verbatim. Neither
/// track writes the other: derivation never becomes a semantic write.
///
/// The collision order is the DERIVED-MODE tie-break: nodes are processed in
/// NODE-ID ORDER (stable, replica-independent — every client derives the
/// same assignment from the same log), pinned keys reserving theirs first.
/// This deliberately replaces the legacy sequential assignment (the stored
/// value's insertion order) — the cutover contract, recorded in the golden
/// vectors.
///
/// The cache contract: a derived value may be memoized ONLY under a key
/// covering the COMPLETE derivation inputs — [derivedCitekeyFingerprint] is
/// that key (pattern + every node's id, pin state, and entry). Wiping the
/// cache and recomputing yields identical output by construction.
library;

import 'dart:convert';

import 'citekey.dart';

/// One library member's derivation input. [pinnedKey] is the pinned
/// override (the authored value, verbatim); null = unpinned.
class DerivedCitekeyNode {
  const DerivedCitekeyNode({
    required this.nodeId,
    required this.entry,
    this.pinnedKey,
  });

  final String nodeId;
  final CitekeyEntry entry;
  final String? pinnedKey;
}

/// Derive the whole library's citekeys: pinned nodes keep their authored
/// key (and reserve it case-insensitively); unpinned nodes render the
/// pattern from their entry (absent/uncompilable pattern → the workspace
/// default; a valid empty render stays empty) and take the first free
/// a/b/c… suffix against the pinned keys plus the already-assigned derived
/// keys, processing in node-id order. Deterministic: the same inputs yield
/// the same map in any input order.
Map<String, String> deriveLibraryCitekeys(
  String? pattern,
  List<DerivedCitekeyNode> nodes,
) {
  final sorted = [...nodes]..sort((a, b) => a.nodeId.compareTo(b.nodeId));
  final out = <String, String>{};
  final taken = <String>{};
  // Pinned overrides reserve their keys first — an authored key always
  // wins its spelling, whatever the node-id order.
  for (final node in sorted) {
    final pinned = node.pinnedKey;
    if (pinned == null || pinned.trim().isEmpty) continue;
    out[node.nodeId] = pinned;
    taken.add(pinned.trim().toLowerCase());
  }
  for (final node in sorted) {
    if (out.containsKey(node.nodeId)) continue;
    final stored = pattern != null
        ? renderCitekeyPattern(pattern, node.entry)
        : null;
    final base =
        stored ?? renderCitekeyPattern(defaultCitekeyPattern, node.entry) ?? '';
    if (base.isEmpty) {
      out[node.nodeId] = '';
      continue;
    }
    if (!taken.contains(base.toLowerCase())) {
      out[node.nodeId] = base;
      taken.add(base.toLowerCase());
      continue;
    }
    var index = 0;
    while (true) {
      final candidate = '$base${citekeyCollisionSuffix(index)}';
      if (!taken.contains(candidate.toLowerCase())) {
        out[node.nodeId] = candidate;
        taken.add(candidate.toLowerCase());
        break;
      }
      index += 1;
    }
  }
  return out;
}

/// The cache key covering the COMPLETE derivation inputs: the pattern plus
/// every node's id, pin state, and entry, sorted by node id. Two input sets
/// with the same fingerprint derive the same map; ANY input change (a
/// metadata edit, a pin flip, a pattern change, a member joining or leaving
/// — the collision-set changes) changes the fingerprint. The serialization
/// is the TS `JSON.stringify` shape (compact, non-ASCII raw) so the
/// fingerprint is byte-identical across clients.
String derivedCitekeyFingerprint(
  String? pattern,
  List<DerivedCitekeyNode> nodes,
) {
  final sorted = [...nodes]..sort((a, b) => a.nodeId.compareTo(b.nodeId));
  return jsonEncode([
    pattern,
    [
      for (final node in sorted)
        [
          node.nodeId,
          node.pinnedKey,
          node.entry.authors,
          node.entry.year,
          node.entry.title,
        ],
    ],
  ]);
}

/// The citekey authority off the sources feature settings record:
/// `"derived"` only on the explicit key, `"legacy"` (the default) for an
/// absent row, an absent key, or any other value (SCHEMA.md "Citations —
/// citekey authority"; the migration script owns the flip).
String citekeyAuthorityOf(Map<String, dynamic>? sourcesSettings) =>
    sourcesSettings != null && sourcesSettings['citekeyAuthority'] == 'derived'
    ? 'derived'
    : 'legacy';

/// The flag-gated derived read — the Flutter twin of the web engine's
/// `derivedCitekeysFor` gate (`apps/web/src/features/sources/derivedCitekey.ts`).
/// Under `citekeyAuthority: "derived"` the library map computes from the
/// caller-gathered derivation inputs (the store adapter lands with the first
/// citekey display surface — no Flutter surface renders citekeys yet);
/// under the default `"legacy"` authority the read answers null and the
/// stored values keep their authority — the legacy behavior is
/// byte-identical to before this module existed. The memo key is the
/// domain's fingerprint (the complete derivation inputs), so any metadata
/// edit, pin flip, pattern change, or membership change invalidates, and
/// wiping the cache recomputes byte-identical output ([reset] is the test
/// seam proving it).
class DerivedCitekeyMemo {
  String? _fingerprint;
  Map<String, String>? _map;

  /// The library's derived citekeys, or null under the legacy authority
  /// (the caller falls back to the stored-value reads).
  Map<String, String>? mapFor(
    Map<String, dynamic>? sourcesSettings,
    List<DerivedCitekeyNode> nodes,
  ) {
    if (citekeyAuthorityOf(sourcesSettings) != 'derived') return null;
    final rawPattern = sourcesSettings?['citekeyPattern'];
    final pattern = rawPattern is String ? rawPattern : null;
    final fingerprint = derivedCitekeyFingerprint(pattern, nodes);
    final cached = _map;
    if (_fingerprint == fingerprint && cached != null) return cached;
    final derived = deriveLibraryCitekeys(pattern, nodes);
    _fingerprint = fingerprint;
    _map = derived;
    return derived;
  }

  /// The test seam: drop the memo (the next read recomputes — identical
  /// output).
  void reset() {
    _fingerprint = null;
    _map = null;
  }
}
