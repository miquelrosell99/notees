import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/repositories/node_cache_repository.dart';
import 'package:notees/domain/models/relay/hlc.dart';
import 'package:notees/domain/models/relay/operation_envelope.dart';
import 'package:notees/domain/services/disposition_policy.dart';
import 'package:notees/domain/services/remote_deterministic_apply.dart';
import 'package:notees/features/home/providers/sync_status_provider.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

const _ws = '0192e000-0000-7000-8000-00000000c001';
const _actor = '0192e000-0000-7000-8000-00000000c002';

OperationEnvelope _env(
  int seq,
  String opType,
  Map<String, dynamic> payload, {
  List<String>? affected,
}) =>
    OperationEnvelope(
      id: '0192e000-0000-7000-8000-${(0x7000 + seq).toRadixString(16).padLeft(12, '0')}',
      workspaceId: _ws,
      actorId: _actor,
      deviceId: 'remote-dev',
      hlc: Hlc(physical: 1735000000000 + seq * 100, logical: 0),
      affectedNodeIds: affected ?? const [],
      opType: opType,
      payload: payload,
      timestamp: DateTime.fromMillisecondsSinceEpoch(
        1735000000000 + seq * 100,
        isUtc: true,
      ).toIso8601String(),
    );

OperationEnvelope _createNode(int seq, String objectId, String title) => _env(
      seq,
      'object.create',
      {
        'objectId': objectId,
        'isEmbedded': false,
        'classIds': <String>[],
        'tagIds': <String>[],
        'contentAst': [
          {'type': 'text', 'text': title},
        ],
      },
      affected: [objectId],
    );

Future<AppDatabase> _freshDb() async {
  final raw = await databaseFactoryFfi.openDatabase(
    ':memory:',
    options: OpenDatabaseOptions(singleInstance: false),
  );
  final db = AppDatabase.fromDatabase(raw);
  await db.database;
  await db.initializeSchema();
  return db;
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  group('v53 remote materialization migration', () {
    test('guarded columns, backfill seq_source markers, and idempotent re-entry', () async {
      final db = await _freshDb();
      try {
        final raw = await db.database;
        await raw.insert('relay_operations', {
          'id': _env(1, 'object.create', {}).id,
          'workspace_id': _ws,
          'actor_id': _actor,
          'hlc_physical': 1,
          'hlc_logical': 0,
          'affected_node_ids': '[]',
          'op_type': 'object.create',
          'payload': '{}',
          'timestamp': '2026-01-01T00:00:00.000Z',
          'is_local': 0,
          'server_seq': null,
          'seq_source': null,
        });
        await raw.insert('relay_operations', {
          'id': _env(2, 'object.create', {}).id,
          'workspace_id': _ws,
          'actor_id': _actor,
          'hlc_physical': 2,
          'hlc_logical': 0,
          'affected_node_ids': '[]',
          'op_type': 'object.create',
          'payload': '{}',
          'timestamp': '2026-01-01T00:00:00.000Z',
          'is_local': 1,
          'server_seq': null,
          'seq_source': null,
        });
        // Simulate v52 state lacking v53 columns/tables.
        await raw.execute('DROP TABLE pending_dependency');
        await raw.execute('DROP TABLE quarantined_envelope');
        await raw.execute('ALTER TABLE relay_operations DROP COLUMN server_seq');
        await raw.execute('ALTER TABLE relay_operations DROP COLUMN seq_source');

        // Crash mid-migration inside a transaction rolls back every ALTER/CREATE.
        await expectLater(
          raw.transaction((txn) async {
            await migrateRemoteMaterializationV53(txn);
            throw StateError('injected crash before migration commit');
          }),
          throwsA(isA<StateError>()),
        );
        final afterCrashCols = await raw.rawQuery('PRAGMA table_info(relay_operations)');
        expect(afterCrashCols.any((c) => c['name'] == 'server_seq'), isFalse);
        final pendingTables = await raw.rawQuery(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'pending_dependency'",
        );
        expect(pendingTables, isEmpty);

        // Re-enter migration cleanly twice — idempotent.
        await migrateRemoteMaterializationV53(raw);
        await migrateRemoteMaterializationV53(raw);

        final rows = await raw.rawQuery(
          'SELECT is_local, server_seq, seq_source FROM relay_operations ORDER BY hlc_physical',
        );
        expect(rows[0], {'is_local': 0, 'server_seq': null, 'seq_source': 'legacy_unknown'});
        expect(rows[1], {'is_local': 1, 'server_seq': null, 'seq_source': 'local'});
        expect(await raw.rawQuery('SELECT COUNT(*) AS n FROM pending_dependency'), [
          {'n': 0},
        ]);
      } finally {
        await db.close();
      }
    });
  });

  group('RemoteDeterministicApplier atomicity and separation', () {
    test('partial writes and SQLite constraint errors roll back and disposition store_error with full envelope', () async {
      final db = await _freshDb();
      try {
        final raw = await db.database;
        const tagA = '0192e000-0000-7000-8000-00000000d001';
        const tagB = '0192e000-0000-7000-8000-00000000d002';
        const obj = '0192e000-0000-7000-8000-00000000d0a1';
        const okObj = '0192e000-0000-7000-8000-00000000d0b1';
        await raw.execute('''
          CREATE TRIGGER fail_tag_b BEFORE INSERT ON tag_member_set
          WHEN NEW.tag_id = '$tagB'
          BEGIN SELECT RAISE(ABORT, 'injected_tag_insert_failure'); END
        ''');

        final failing = _env(
          1,
          'object.create',
          {
            'objectId': obj,
            'isEmbedded': false,
            'classIds': <String>[],
            'tagIds': [tagA, tagB],
            'contentAst': [
              {'type': 'text', 'text': 'will fail'},
            ],
          },
          affected: [obj],
        );
        final good = _createNode(2, okObj, 'sibling survives');
        final applier = RemoteDeterministicApplier(db, NodeCacheRepository(db), AsyncMutex());

        final out = await applier.applyBatch(
          [failing, good],
          seqs: {failing.id: 1, good.id: 2},
        );
        expect(out.dispositions, hasLength(1));
        expect(out.dispositions.single.errorClass, 'store_error');
        expect(out.dispositions.single.dispositionKind, 'store_error');

        // Every partial write of the failing envelope rolled back atomically.
        expect(await NodeCacheRepository(db).getByUuid(obj), isNull);
        expect(
          await raw.query('tag_member_set', where: 'node_uuid = ?', whereArgs: [obj]),
          isEmpty,
        );
        expect(await NodeCacheRepository(db).getByUuid(okObj), isNotNull);

        // Disposition carries full envelope + causal timestamps and dedupe record.
        final q = await applier.quarantinedRows();
        expect(q, hasLength(1));
        expect(q.single['relay_seq'], 1);
        expect(q.single['error_class'], 'store_error');
        expect(q.single['quarantined_at'], failing.timestamp);
        expect(q.single['legacy_partial'], 0);
        final full = jsonDecode(q.single['envelope_json'] as String) as Map<String, dynamic>;
        expect(full['deviceId'], 'remote-dev');
        expect(full['timestamp'], failing.timestamp);

        final ops = await raw.query('relay_operations', where: 'id = ?', whereArgs: [failing.id]);
        expect(ops, hasLength(1));
        expect(ops.single['is_local'], 0);
        expect(ops.single['server_seq'], 1);
        expect(ops.single['seq_source'], 'relay');
        expect(await applier.pendingDependencyCount(), 0);
      } finally {
        await db.close();
      }
    });

    test('parked NotFound rows are NOT in relay_operations until drained cleanly', () async {
      final db = await _freshDb();
      try {
        final raw = await db.database;
        const target = '0192e000-0000-7000-8000-00000000e001';
        final update = _env(
          20,
          'object.update',
          {
            'objectId': target,
            'contentAst': [
              {'type': 'text', 'text': 'after create'},
            ],
          },
          affected: [target],
        );
        final create = _createNode(2, target, 'initial');
        final applier = RemoteDeterministicApplier(db, NodeCacheRepository(db), AsyncMutex());

        await applier.applyBatch([update], seqs: {update.id: 1});
        expect(await applier.pendingDependencyCount(), 1);
        expect(
          await raw.query('relay_operations', where: 'id = ?', whereArgs: [update.id]),
          isEmpty,
        );
        expect(await applier.remoteQuarantinedCount(), 0);

        await applier.applyBatch([create], seqs: {create.id: 2});
        expect(await applier.pendingDependencyCount(), 0);
        expect(
          await raw.query('relay_operations', where: 'id = ?', whereArgs: [update.id]),
          hasLength(1),
        );
        expect((await NodeCacheRepository(db).getByUuid(target))!.displayName, 'after create');

        final fin = await applier.finalizeRemoteGeneration();
        expect(fin.terminalizedCount, 0);
      } finally {
        await db.close();
      }
    });
  });

  group('SyncStatusProvider remote health labeling', () {
    test('non-fresh projection health never renders bare Up to date and keeps outbox counts separate', () {
      final provider = SyncStatusProvider();
      provider.setRemoteMaterialization(
        health: ProjectionHealth.quarantined,
        remoteQuarantined: 2,
      );
      expect(provider.phase, SyncPhase.degraded);
      expect(provider.headline, isNot('Up to date'));
      expect(provider.headline, 'Some remote changes could not be applied');
      expect(provider.remoteQuarantinedCount, 2);
      expect(provider.pendingCount, 0);
      expect(provider.supportingLine, contains('2 remote operation(s)'));

      provider.setRemoteMaterialization(
        health: ProjectionHealth.behind,
        remoteDeferred: 3,
      );
      expect(provider.phase, SyncPhase.degraded);
      expect(provider.headline, 'Updating local copy…');
      expect(provider.supportingLine, contains('3'));

      // Dismissing an error must not clear degraded labeling into clean upToDate.
      provider.syncFailed(StateError('net'));
      expect(provider.phase, SyncPhase.attention);
      provider.dismissError();
      expect(provider.phase, SyncPhase.degraded);
      expect(provider.headline, isNot('Up to date'));

      provider.setRemoteMaterialization(health: ProjectionHealth.fresh);
      expect(provider.phase, SyncPhase.upToDate);
      expect(provider.headline, 'Up to date');
      provider.dispose();
    });
  });
}
