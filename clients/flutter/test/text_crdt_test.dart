import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/repositories/node_cache_repository.dart';
import 'package:notees/domain/models/relay/operation_envelope.dart';
import 'package:notees/domain/services/relay_appliers.dart';
import 'package:notees/domain/services/text_crdt.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('object.text.merge golden vectors converge across every delivery permutation', () async {
    sqfliteFfiInit();
    for (final fixtureName in ['object-text-merge.json', 'object-text-mark-merge.json']) {
      await _checkMergeFixture(fixtureName);
    }
  });
}

Future<void> _checkMergeFixture(String fixtureName) async {
  final fixture = jsonDecode(
    File('test/fixtures/wire/$fixtureName').readAsStringSync(),
  ) as Map<String, dynamic>;
    final expected = (fixture['expectedContent'] as Map).cast<String, dynamic>();
    final byNode = <String, List<OperationEnvelope>>{};
    for (final raw in fixture['envelopes'] as List) {
      final env = OperationEnvelope.fromJson((raw as Map).cast<String, dynamic>());
      byNode.putIfAbsent(env.payload['objectId'] as String, () => []).add(env);
    }

    Iterable<List<T>> permutations<T>(List<T> items) sync* {
      if (items.length <= 1) {
        yield List<T>.from(items);
        return;
      }
      for (var i = 0; i < items.length; i++) {
        final rest = [...items.sublist(0, i), ...items.sublist(i + 1)];
        for (final tail in permutations(rest)) {
          yield [items[i], ...tail];
        }
      }
    }

    for (final entry in byNode.entries) {
      final create = entry.value.first;
      final merges = entry.value.sublist(1);
      String? referenceState;
      for (final order in permutations(merges)) {
        final ffiDb = await databaseFactoryFfi.openDatabase(
          ':memory:',
          options: OpenDatabaseOptions(singleInstance: false),
        );
        final db = AppDatabase.fromDatabase(ffiDb);
        await db.initializeSchema();
        final cache = NodeCacheRepository(db);
        final appliers = RelayAppliers(cache);
        await appliers.apply(create);
        for (final env in order) {
          await appliers.apply(env);
        }
        final row = await cache.getByUuid(entry.key);
        expect(jsonDecode(row!.name), expected[entry.key]);
        final state = await cache.dumpTextCrdt(entry.key);
        referenceState ??= state;
        expect(state, referenceState);

        var pure = seedTextState((create.payload['contentAst'] as List?)?.map((e) => (e as Map).cast<String, dynamic>()).toList() ?? []);
        for (final env in order) {
          pure = applyTextMerge(
            pure,
            materializeText(pure),
            env.payload,
            env.id,
            hlc: (physical: env.hlc.physical, logical: env.hlc.logical),
          );
        }
        expect(materializeText(pure), expected[entry.key]);
        await db.close();
      }
    }
}
