import 'dart:convert';

import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/core/constants/system.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/repositories/node_cache_repository.dart';
import 'package:notees/domain/models/relay/store_errors.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

/// S4 freshness-barrier Flutter companions:
///
///  1. Interactive writes are FAIL-LOUD on a local applier guard rejection
///     (`_applyAndRecordLocal` records `failed` / `local_guard` on the durable
///     outbox row and rethrows the `StoreError` — never a silently unapplied
///     "successful" write).
///  2. `rebuildLocalDerivedState` replays the archive in RELAY order:
///     `server_seq` first (`NULLS LAST` for local/`legacy_unknown` rows), then
///     HLC/rowid — cross-device clock skew must not reorder a dependent op
///     ahead of the op it depends on.
///  3. The remote-materialization migration is guarded and idempotent across
///     a crash between its column additions.
void main() {
  sqfliteFfiInit();

  const workspaceId = 'ws-freshness-s4';
  const device = 'dev-freshness-s4';
  const user1 = 'user-freshness-s4';

  /// A dio the tests never call (enqueue/rebuild are fully local).
  Dio neverDio() => Dio(BaseOptions(baseUrl: 'https://notees.example.com/api'));

  Future<AppDatabase> freshDatabase() async {
    final ffiDb = await databaseFactoryFfi.openDatabase(
      ':memory:',
      options: OpenDatabaseOptions(singleInstance: false),
    );
    final database = AppDatabase.fromDatabase(ffiDb);
    await database.initializeSchema();
    final cache = NodeCacheRepository(database);
    await cache.upsertClass(uuid: 'class-1', name: 'Class');
    await cache.upsertPropertySchema(
      PropertySchemaRow(
        uuid: '55555555-5555-7555-8555-5555555555a1',
        workspaceId: workspaceId,
        name: 'P',
      ),
    );
    return database;
  }

  group('interactive write local guard (fail-loud)', () {
    late AppDatabase database;
    late SyncV2Service service;

    setUp(() async {
      database = await freshDatabase();
      service = SyncV2Service(
        database: database,
        dio: neverDio(),
        clientId: device,
      );
      await service.setWorkspaceId(workspaceId);
    });

    tearDown(() async {
      await database.close();
      AppDatabase.reset();
    });

    test(
      'a local applier guard rejection records failed/local_guard on the '
      'durable outbox row and rethrows the StoreError',
      () async {
        // Seed the delete-locked Inbox page so the delete reaches the
        // MoveGuard instead of a plain not-found.
        await service.enqueue(
          type: 'create',
          nodeUuid: SystemPageUuids.inbox,
          contentAst: const [
            {'type': 'text', 'text': 'Inbox'},
          ],
          isPage: true,
        );

        await expectLater(
          service.enqueue(type: 'delete', nodeUuid: SystemPageUuids.inbox),
          throwsA(isA<StoreError>()),
        );

        final db = await database.database;
        final rows = await db.rawQuery(
          "SELECT state, error_class, envelope_id FROM relay_outbox "
          "WHERE state = 'failed'",
        );
        expect(rows.length, 1, reason: 'exactly one row rests at failed');
        expect(rows.first['error_class'], 'local_guard');
        expect((rows.first['envelope_id'] as String).isNotEmpty, isTrue);

        // The write intent is DURABLE (the guard is often a not-yet-arrived
        // dependency, not a bad op) — never quarantined by a local guard.
        final quarantined = await db.rawQuery(
          "SELECT COUNT(*) AS n FROM relay_outbox WHERE state = 'quarantined'",
        );
        expect(quarantined.first['n'], 0);
      },
    );
  });

  group('archive replay order (server_seq, NULLS LAST)', () {
    late AppDatabase database;
    late SyncV2Service service;
    late NodeCacheRepository cache;

    setUp(() async {
      database = await freshDatabase();
      cache = NodeCacheRepository(database);
      service = SyncV2Service(
        database: database,
        dio: neverDio(),
        clientId: device,
      );
      await service.setWorkspaceId(workspaceId);
    });

    tearDown(() async {
      await database.close();
      AppDatabase.reset();
    });

    Future<void> insertArchiveRow({
      required String id,
      required String opType,
      required Map<String, dynamic> payload,
      required List<String> affected,
      required int hlcPhysical,
      int? serverSeq,
      required String seqSource,
      int isLocal = 0,
    }) async {
      final db = await database.database;
      await db.insert('relay_operations', {
        'id': id,
        'workspace_id': workspaceId,
        'actor_id': user1,
        'hlc_physical': hlcPhysical,
        'hlc_logical': 0,
        'affected_node_ids': jsonEncode(affected),
        'op_type': opType,
        'payload': jsonEncode(payload),
        'timestamp': '2026-12-21T12:00:00.000Z',
        'is_local': isLocal,
        'server_seq': serverSeq,
        'seq_source': seqSource,
      });
    }

    test(
      'cross-device clock skew replays in relay-seq order, not HLC order — '
      'the dependent property.set applies after the create it targets',
      () async {
        const createPayload = {
          'objectId': '11111111-1111-7111-8111-1111111111a1',
          'contentAst': [
            {'type': 'text', 'text': 'Seq order host'},
          ],
          'isEmbedded': false,
          'classIds': <String>[],
        };
        const setPayload = {
          'objectId': '11111111-1111-7111-8111-1111111111a1',
          'propertySchemaId': '55555555-5555-7555-8555-5555555555a1',
          'value': 'seq-order-wins',
          'idx': 0,
        };
        // Relay materialization: seq 1 creates the node (device clock AHEAD),
        // seq 2 sets the property (device clock BEHIND). HLC order would apply
        // the set first and lose it to a not-found skip.
        await insertArchiveRow(
          id: 'r-create',
          opType: 'object.create',
          payload: createPayload,
          affected: const ['11111111-1111-7111-8111-1111111111a1'],
          hlcPhysical: 5000,
          serverSeq: 1,
          seqSource: 'relay',
        );
        await insertArchiveRow(
          id: 'r-set',
          opType: 'property.set',
          payload: setPayload,
          affected: const ['11111111-1111-7111-8111-1111111111a1'],
          hlcPhysical: 1000,
          serverSeq: 2,
          seqSource: 'relay',
        );
        // A local-authored row (no relay seq) replays after every seq-ordered
        // row regardless of its higher HLC.
        await insertArchiveRow(
          id: 'r-local',
          opType: 'object.create',
          payload: {
            'objectId': '11111111-1111-7111-8111-1111111111b2',
            'contentAst': const [
              {'type': 'text', 'text': 'Local row'},
            ],
            'isEmbedded': false,
            'classIds': <String>[],
          },
          affected: const ['11111111-1111-7111-8111-1111111111b2'],
          hlcPhysical: 9000,
          serverSeq: null,
          seqSource: 'local',
          isLocal: 1,
        );

        final replayed = await service.rebuildLocalDerivedState();
        expect(replayed, 3);

        expect(await cache.getByUuid('11111111-1111-7111-8111-1111111111a1'), isNotNull);
        expect(await cache.getByUuid('11111111-1111-7111-8111-1111111111b2'), isNotNull);
        final authored = (await cache.getEffectiveProperties('11111111-1111-7111-8111-1111111111a1'))
            .where((row) => row.source == 'authored')
            .toList();
        expect(authored.length, 1);
        expect(authored.first.value, 'seq-order-wins');
      },
    );
  });

  group('remote-materialization v53 migration (crash-safe re-entry)', () {
    test(
      'a crash between the column additions re-runs idempotently and the '
      'seq_source backfill never pretends guessed order is relay seq',
      () async {
        final ffiDb = await databaseFactoryFfi.openDatabase(
          ':memory:',
          options: OpenDatabaseOptions(singleInstance: false),
        );

        // A pre-migration archive: relay_operations WITHOUT server_seq /
        // seq_source, holding one local row and one legacy remote row.
        await ffiDb.execute('''
          CREATE TABLE relay_operations (
            id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL,
            actor_id TEXT NOT NULL,
            hlc_physical INTEGER NOT NULL,
            hlc_logical INTEGER NOT NULL,
            affected_node_ids TEXT NOT NULL,
            op_type TEXT NOT NULL,
            payload TEXT NOT NULL,
            timestamp TEXT NOT NULL,
            is_local INTEGER NOT NULL DEFAULT 0
          )
        ''');
        await ffiDb.insert('relay_operations', {
          'id': 'legacy-local',
          'workspace_id': workspaceId,
          'actor_id': user1,
          'hlc_physical': 1,
          'hlc_logical': 0,
          'affected_node_ids': '[]',
          'op_type': 'object.create',
          'payload': '{}',
          'timestamp': '2026-12-21T12:00:00.000Z',
          'is_local': 1,
        });
        await ffiDb.insert('relay_operations', {
          'id': 'legacy-remote',
          'workspace_id': workspaceId,
          'actor_id': user1,
          'hlc_physical': 2,
          'hlc_logical': 0,
          'affected_node_ids': '[]',
          'op_type': 'object.create',
          'payload': '{}',
          'timestamp': '2026-12-21T12:00:01.000Z',
          'is_local': 0,
        });

        // CRASH SIMULATION: the first run adds server_seq then dies before
        // seq_source. Re-entry must finish the job without touching the
        // existing column or re-backfilling rows.
        await migrateRemoteMaterializationV53(ffiDb);
        await ffiDb.execute('ALTER TABLE relay_operations DROP COLUMN seq_source');

        // Re-run after the crash.
        await migrateRemoteMaterializationV53(ffiDb);
        // And a full second pass proves idempotence.
        await migrateRemoteMaterializationV53(ffiDb);

        final cols = await ffiDb.rawQuery(
          'PRAGMA table_info(relay_operations)',
        );
        final names = cols.map((c) => c['name'] as String).toList();
        expect(names, containsAll(['server_seq', 'seq_source']));

        final rows = await ffiDb.rawQuery(
          'SELECT id, seq_source, server_seq FROM relay_operations ORDER BY id',
        );
        final byId = {for (final r in rows) r['id'] as String: r};
        expect(byId['legacy-local']!['seq_source'], 'local');
        expect(byId['legacy-local']!['server_seq'], isNull);
        expect(byId['legacy-remote']!['seq_source'], 'legacy_unknown');
        expect(byId['legacy-remote']!['server_seq'], isNull);

        await ffiDb.close();
      },
    );
  });
}
