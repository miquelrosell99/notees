import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:notees/domain/services/citekey.dart';
import 'package:notees/domain/services/citekey_derive.dart';

/// The shared citekey golden vectors, run against the Dart port.
///
/// `packages/domain/fixtures/sources/citekey-pattern.json` +
/// `citekey-generate.json` + `citekey-derive.json` (SCHEMA.md "Sources —
/// shared parity contracts" and "Citations — citekey authority") are the
/// single language-independent source the TypeScript reference suite
/// (`packages/domain/test/sources-golden.test.ts`), the GTK suite
/// (`clients/gtk/tests/test_citekey_vectors.py`), and this suite all
/// consume: the pattern compile + render, the generation + collision
/// suffixing, and the derived-citekey authority's read contract (pinned
/// reservation first, then node-id-order collision assignment).
///
/// The files are read from the monorepo checkout (the Flutter client lives
/// in-tree; CI checks the whole repo out) — never vendored, so drift is
/// impossible by construction.
void main() {
  const vectorsDir = '../../packages/domain/fixtures/sources';

  Map<String, dynamic> vectors(String name) =>
      jsonDecode(File('$vectorsDir/$name').readAsStringSync())
          as Map<String, dynamic>;

  CitekeyEntry entryOf(Map<String, dynamic> raw) => CitekeyEntry(
    authors: (raw['authors'] as List).cast<String>(),
    year: raw['year'],
    title: raw['title'] as String,
  );

  group('golden: citekey pattern compile + render (citekey-pattern.json)', () {
    final data = vectors('citekey-pattern.json');
    for (final vector
        in (data['vectors'] as List).cast<Map<String, dynamic>>()) {
      test(vector['name'] as String, () {
        final compiled = compileCitekeyPattern(vector['pattern'] as String);
        final expect_ = vector['expect'] as Map<String, dynamic>;
        if (expect_['ok'] as bool) {
          expect(
            compiled.ok,
            isTrue,
            reason: 'expected compile, got: ${compiled.error}',
          );
          expect(
            compiled.render!(entryOf(vector['entry'] as Map<String, dynamic>)),
            expect_['rendered'],
          );
        } else {
          expect(compiled.ok, isFalse, reason: 'expected the compile to fail');
          expect(compiled.error, contains(expect_['errorContains']));
        }
      });
    }
  });

  group(
    'golden: citekey generation + collision suffixing (citekey-generate.json)',
    () {
      final data = vectors('citekey-generate.json');
      for (final vector
          in (data['vectors'] as List).cast<Map<String, dynamic>>()) {
        test(vector['name'] as String, () {
          expect(
            generateCitekey(
              vector['pattern'] as String?,
              entryOf(vector['entry'] as Map<String, dynamic>),
              (vector['existing'] as List).cast<String>(),
            ),
            vector['expect'],
          );
        });
      }
    },
  );

  group(
    'golden: derived citekeys — the cutover authority (citekey-derive.json)',
    () {
      final data = vectors('citekey-derive.json');
      for (final vector
          in (data['vectors'] as List).cast<Map<String, dynamic>>()) {
        test(vector['name'] as String, () {
          final nodes = [
            for (final raw
                in (vector['nodes'] as List).cast<Map<String, dynamic>>())
              DerivedCitekeyNode(
                nodeId: raw['nodeId'] as String,
                entry: entryOf(raw['entry'] as Map<String, dynamic>),
                pinnedKey: raw['pinnedKey'] as String?,
              ),
          ];
          final expectMap = (vector['expect'] as Map).cast<String, String>();
          expect(
            deriveLibraryCitekeys(vector['pattern'] as String?, nodes),
            expectMap,
          );
          // Determinism: any input order derives the identical map.
          expect(
            deriveLibraryCitekeys(
              vector['pattern'] as String?,
              nodes.reversed.toList(),
            ),
            expectMap,
          );
        });
      }

      test(
        'the fingerprint covers every derivation input (cache-invalidation contract)',
        () {
          const base = [
            DerivedCitekeyNode(
              nodeId: 'a',
              entry: CitekeyEntry(
                authors: ['Lovelace, Ada'],
                year: 1843,
                title: 'Notes',
              ),
            ),
            DerivedCitekeyNode(
              nodeId: 'b',
              entry: CitekeyEntry(
                authors: ['Curie, Marie'],
                year: 1903,
                title: 'Radium',
              ),
              pinnedKey: 'curie',
            ),
          ];
          final fingerprint = derivedCitekeyFingerprint(null, base);
          // Input order never changes the fingerprint.
          expect(
            derivedCitekeyFingerprint(null, base.reversed.toList()),
            fingerprint,
          );
          // The pattern is an input.
          expect(derivedCitekeyFingerprint('[auth]', base), isNot(fingerprint));
          // A metadata edit is an input.
          expect(
            derivedCitekeyFingerprint(null, [
              const DerivedCitekeyNode(
                nodeId: 'a',
                entry: CitekeyEntry(
                  authors: ['Lovelace, Ada'],
                  year: 1844,
                  title: 'Notes',
                ),
              ),
              base[1],
            ]),
            isNot(fingerprint),
          );
          // A pin flip is an input.
          expect(
            derivedCitekeyFingerprint(null, [
              base[0],
              const DerivedCitekeyNode(
                nodeId: 'b',
                entry: CitekeyEntry(
                  authors: ['Curie, Marie'],
                  year: 1903,
                  title: 'Radium',
                ),
              ),
            ]),
            isNot(fingerprint),
          );
          // A member joining/leaving (the collision set) is an input.
          expect(
            derivedCitekeyFingerprint(null, [base[0]]),
            isNot(fingerprint),
          );
          expect(
            derivedCitekeyFingerprint(null, [
              ...base,
              const DerivedCitekeyNode(
                nodeId: 'c',
                entry: CitekeyEntry(authors: [], year: null, title: ''),
              ),
            ]),
            isNot(fingerprint),
          );
        },
      );

      test('wiping the cache and recomputing yields identical output', () {
        const nodes = [
          DerivedCitekeyNode(
            nodeId: 'a',
            entry: CitekeyEntry(
              authors: ['Lovelace, Ada'],
              year: 1843,
              title: 'Notes',
            ),
          ),
          DerivedCitekeyNode(
            nodeId: 'b',
            entry: CitekeyEntry(
              authors: ['Lovelace, Ada'],
              year: 1843,
              title: 'Notes',
            ),
          ),
        ];
        final first = deriveLibraryCitekeys(null, nodes);
        final recomputed = deriveLibraryCitekeys(null, nodes);
        expect(recomputed, first);
      });
    },
  );

  group(
    'the citekeyAuthority flag gate (the legacy default is byte-identical)',
    () {
      const nodes = [
        DerivedCitekeyNode(
          nodeId: 'a',
          entry: CitekeyEntry(
            authors: ['Lovelace, Ada'],
            year: 1843,
            title: 'Notes on the Analytical Engine',
          ),
        ),
      ];

      test('an absent row, an absent key, or any other value reads legacy', () {
        expect(citekeyAuthorityOf(null), 'legacy');
        expect(citekeyAuthorityOf(const {}), 'legacy');
        expect(
          citekeyAuthorityOf(const {'citekeyAuthority': 'legacy'}),
          'legacy',
        );
        expect(
          citekeyAuthorityOf(const {'citekeyAuthority': 'something-else'}),
          'legacy',
        );
        expect(
          citekeyAuthorityOf(const {'citekeyAuthority': 'derived'}),
          'derived',
        );
      });

      test('the legacy authority answers null and the stored values rule', () {
        final memo = DerivedCitekeyMemo();
        expect(memo.mapFor(null, nodes), isNull);
        expect(
          memo.mapFor(const {'citekeyPattern': '[auth:lower]'}, nodes),
          isNull,
        );
      });

      test(
        'the derived authority computes on read and memoizes under the fingerprint',
        () {
          final memo = DerivedCitekeyMemo();
          const settings = {'citekeyAuthority': 'derived'};
          final initial = memo.mapFor(settings, nodes);
          expect(initial, {'a': 'lovelace1843notesonthe'});
          // A memo hit: the same map instance while no input moved.
          expect(memo.mapFor(settings, nodes), same(initial));
          // A metadata edit invalidates (the fingerprint covers the entry).
          const edited = [
            DerivedCitekeyNode(
              nodeId: 'a',
              entry: CitekeyEntry(
                authors: ['Lovelace, Ada'],
                year: 1844,
                title: 'Notes on the Analytical Engine',
              ),
            ),
          ];
          final recomputed = memo.mapFor(settings, edited);
          expect(recomputed, {'a': 'lovelace1844notesonthe'});
          expect(recomputed, isNot(same(initial)));
          // Wiping the cache recomputes byte-identical output.
          memo.reset();
          expect(memo.mapFor(settings, edited), recomputed);
        },
      );

      test('the settings pattern drives the derivation', () {
        final memo = DerivedCitekeyMemo();
        const settings = {
          'citekeyAuthority': 'derived',
          'citekeyPattern': '[auth:lower]',
        };
        expect(memo.mapFor(settings, nodes), {'a': 'lovelace'});
      });
    },
  );
}
