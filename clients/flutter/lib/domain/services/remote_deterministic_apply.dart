import 'dart:async';
import 'dart:convert';

import 'package:sqflite_sqlcipher/sqflite.dart';

import '../../data/local/app_database.dart';
import '../../data/repositories/node_cache_repository.dart';
import '../models/relay/operation_envelope.dart';
import '../models/relay/store_errors.dart';
import 'disposition_policy.dart';
import 'relay_appliers.dart';

/// Simple FIFO async mutex — serializes service-authored applies so local
/// echo/flush writes never interleave inside a remote transaction unit.
class AsyncMutex {
  Future<void> _tail = Future<void>.value();

  Future<T> run<T>(Future<T> Function() action) {
    final completer = Completer<T>();
    _tail = _tail.then((_) async {
      try {
        completer.complete(await action());
      } catch (e, st) {
        completer.completeError(e, st);
      }
    });
    return completer.future;
  }
}

typedef RemoteAppliedItem = ({
  OperationEnvelope envelope,
  bool changed,
  bool fromDrain,
});

typedef RemoteDispositionItem = ({
  OperationEnvelope envelope,
  String errorClass,
  String dispositionKind,
  String message,
});

class RemoteApplyBatchOutcome {
  const RemoteApplyBatchOutcome({
    required this.applied,
    required this.dispositions,
    required this.parkedIds,
  });

  /// Cleanly applied envelopes (direct + event-driven drain) in exact apply
  /// order — `changed` is false for LWW-ignored clean applies (still recorded
  /// in `relay_operations` for idempotent dedupe, matching TS `applied_envelope`).
  final List<RemoteAppliedItem> applied;
  final List<RemoteDispositionItem> dispositions;
  final List<String> parkedIds;
}

class RemoteFinalizeOutcome {
  const RemoteFinalizeOutcome({
    required this.applied,
    required this.dispositions,
    required this.drainedCount,
    required this.terminalizedCount,
  });

  final List<RemoteAppliedItem> applied;
  final List<RemoteDispositionItem> dispositions;
  final int drainedCount;
  final int terminalizedCount;
}

/// Deterministic remote apply for Flutter's local projection (`@notees/store`
/// `Store.applyRemoteDeterministic` port):
/// - input envelopes sorted by relay `(seq, id)` and preflight-validated by
///   the caller BEFORE any store write (validation/decrypt halts never enter);
/// - each envelope applies inside its OWN root `db.transaction` bound via
///   [runWithDatabaseExecutor] so every `_cache` repository statement joins
///   that transaction and rolls back completely on any throw;
/// - `NodeNotFoundError` parks durably in `pending_dependency` (full envelope
///   JSON, exact relay `seq`, `missing_target_id`, never in `relay_operations`
///   dedupe until actually applied);
/// - other non-validation `StoreError` transitions atomically to
///   `quarantined_envelope` with canonical `error_class`/`disposition_kind`,
///   full `envelope_json`, deterministic `quarantined_at`/`created_at`, AND a
///   `relay_operations` dedupe record so re-pulls skip it idempotently;
/// - after EVERY clean input apply, parked dependencies drain to fixpoint in
///   `(seq, envelope_id)` order — making state and clean apply order pure
///   functions of relay prefix `1..s` independent of page/sub-batch chunking;
/// - `finalizeRemoteGeneration()` drains once more then terminalizes every
///   remaining parked row to `not_found_unresolved` in ONE transaction.
class RemoteDeterministicApplier {
  RemoteDeterministicApplier(this._database, this._cache, this._mutex);

  final AppDatabase _database;
  final NodeCacheRepository _cache;
  final AsyncMutex _mutex;

  Future<int> pendingDependencyCount() => _mutex.run(() async {
    final db = await _database.database;
    return (await db.rawQuery(
          'SELECT COUNT(*) AS n FROM pending_dependency',
        )).first['n']
        as int;
  });

  Future<int> countPendingDependenciesUpTo(int maxSeq) => _mutex.run(() async {
    final db = await _database.database;
    final rows = await db.rawQuery(
      'SELECT COUNT(*) AS n FROM pending_dependency WHERE seq <= ?',
      [maxSeq],
    );
    return rows.first['n'] as int;
  });

  Future<int> remoteQuarantinedCount() => _mutex.run(() async {
    final db = await _database.database;
    return (await db.rawQuery(
          'SELECT COUNT(*) AS n FROM quarantined_envelope',
        )).first['n']
        as int;
  });

  Future<List<String>> pendingDependencyIds() => _mutex.run(() async {
    final db = await _database.database;
    final rows = await db.rawQuery(
      'SELECT envelope_id FROM pending_dependency ORDER BY envelope_id ASC',
    );
    return [for (final r in rows) r['envelope_id'] as String];
  });

  Future<List<Map<String, Object?>>> quarantinedRows() => _mutex.run(() async {
    final db = await _database.database;
    return db.rawQuery(
      'SELECT * FROM quarantined_envelope ORDER BY COALESCE(relay_seq, -1) ASC, id ASC',
    );
  });

  /// Returns existing `is_local` flag (0 server-recorded, 1 local-echo-only),
  /// or null when the envelope id is not yet recorded.
  Future<int?> _existingLocalFlag(
    DatabaseExecutor db,
    String envelopeId,
  ) async {
    final rows = await db.rawQuery(
      'SELECT is_local FROM relay_operations WHERE id = ? LIMIT 1',
      [envelopeId],
    );
    if (rows.isEmpty) return null;
    return (rows.first['is_local'] as num?)?.toInt() ?? 0;
  }

  Future<void> _markServerConfirmed(
    DatabaseExecutor db,
    String envelopeId,
    int seq,
  ) async {
    await db.update(
      'relay_operations',
      {'is_local': 0, 'server_seq': seq, 'seq_source': 'relay'},
      where: 'id = ?',
      whereArgs: [envelopeId],
    );
  }

  Map<String, Object?> _operationRow(
    OperationEnvelope env, {
    required int isLocal,
    required int? serverSeq,
    required String seqSource,
  }) => {
    'id': env.id,
    'workspace_id': env.workspaceId,
    'actor_id': env.actorId,
    'hlc_physical': env.hlc.physical,
    'hlc_logical': env.hlc.logical,
    'affected_node_ids': jsonEncode(env.affectedNodeIds),
    'op_type': env.opType,
    'payload': jsonEncode(env.payload),
    'timestamp': env.timestamp,
    'is_local': isLocal,
    'server_seq': serverSeq,
    'seq_source': seqSource,
  };

  Future<void> _insertQuarantineRow(
    DatabaseExecutor txn,
    OperationEnvelope env, {
    required int? relaySeq,
    required String errorClass,
    required String dispositionKind,
    required String message,
  }) async {
    await txn.insert('quarantined_envelope', {
      'id': env.id,
      'workspace_id': env.workspaceId,
      'op_type': env.opType,
      'error': message,
      'payload': jsonEncode(env.payload),
      'quarantined_at': env.timestamp,
      'hlc_physical': env.hlc.physical,
      'hlc_logical': env.hlc.logical,
      'actor_id': env.actorId,
      'envelope_json': jsonEncode(env.toJson()),
      'relay_seq': relaySeq,
      'error_class': errorClass,
      'disposition_kind': dispositionKind,
      'error_message': message,
      'created_at':
          DateTime.tryParse(env.timestamp)?.millisecondsSinceEpoch ?? 0,
      'legacy_partial': 0,
    }, conflictAlgorithm: ConflictAlgorithm.ignore);
  }

  Future<void> _upsertPending(
    DatabaseExecutor db,
    OperationEnvelope env,
    int seq,
    String message,
    int generation,
  ) async {
    await db.rawInsert(
      '''
      INSERT INTO pending_dependency
        (envelope_id, workspace_id, envelope_json, seq, missing_target_id, last_error, parked_generation)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(envelope_id) DO UPDATE SET
        last_error = excluded.last_error,
        missing_target_id = excluded.missing_target_id
      ''',
      [
        env.id,
        env.workspaceId,
        jsonEncode(env.toJson()),
        seq,
        extractMissingTargetId(message),
        message,
        generation,
      ],
    );
  }

  /// Runs `appliers.apply` with TS `applyEnvelope`'s `translateSqliteError`
  /// parity: non-`StoreError` raw SQLite `DatabaseException` maps to
  /// `CheckConstraintError` (CHECK failures) or `StoreError` (other driver
  /// constraint failures) so semantic dispositions classify identically
  /// instead of halting pull on driver-specific exception types.
  Future<bool> _applyApplier(RelayAppliers appliers, OperationEnvelope env) async {
    try {
      return await appliers.apply(env);
    } on StoreError {
      rethrow;
    } on DatabaseException catch (e) {
      final msg = e.toString();
      final match = RegExp(r'CHECK constraint failed: (.+)$').firstMatch(msg);
      if (match != null) {
        throw CheckConstraintError(
          '${env.opType}: CHECK constraint failed: ${match.group(1)}',
          match.group(1),
          env.opType,
        );
      }
      throw StoreError('${env.opType}: $msg', env.opType);
    }
  }

  /// Drains parked rows to fixpoint. Caller holds [_mutex]. Each unit commits
  /// or rolls back in its own root transaction.
  Future<void> _drainFixpointLocked(
    Database rootDb,
    List<RemoteAppliedItem> applied,
    List<RemoteDispositionItem> dispositions,
  ) async {
    final appliers = RelayAppliers(_cache);
    for (;;) {
      final rows = await rootDb.rawQuery(
        'SELECT envelope_id, envelope_json, seq FROM pending_dependency ORDER BY seq ASC, envelope_id ASC',
      );
      if (rows.isEmpty) return;
      var progress = false;
      for (final row in rows) {
        final id = row['envelope_id'] as String;
        final env = OperationEnvelope.fromJson(
          (jsonDecode(row['envelope_json'] as String) as Map)
              .cast<String, dynamic>(),
        );
        final seq = (row['seq'] as num).toInt();
        final existingFlag = await _existingLocalFlag(rootDb, id);
        if (existingFlag != null) {
          if (existingFlag == 1) {
            await _markServerConfirmed(rootDb, id, seq);
          }
          await rootDb.delete(
            'pending_dependency',
            where: 'envelope_id = ?',
            whereArgs: [id],
          );
          progress = true;
          continue;
        }
        try {
          late final bool didApply;
          await rootDb.transaction((txn) async {
            didApply = await runWithDatabaseExecutor(
              txn,
              () => _applyApplier(appliers, env),
            );
            await txn.insert(
              'relay_operations',
              _operationRow(
                env,
                isLocal: 0,
                serverSeq: seq,
                seqSource: 'relay',
              ),
              conflictAlgorithm: ConflictAlgorithm.replace,
            );
            await txn.delete(
              'pending_dependency',
              where: 'envelope_id = ?',
              whereArgs: [id],
            );
          });
          applied.add((envelope: env, changed: didApply, fromDrain: true));
          progress = true;
        } catch (e) {
          if (e is EnvelopeValidationError || e is! StoreError) rethrow;
          if (e is NodeNotFoundError) {
            await rootDb.update(
              'pending_dependency',
              {
                'last_error': e.message,
                'missing_target_id': extractMissingTargetId(e.message),
              },
              where: 'envelope_id = ?',
              whereArgs: [id],
            );
            continue;
          }
          final storeErr = e;
          final cls = dispositionErrorClass(storeErr);
          await rootDb.transaction((txn) async {
            await _insertQuarantineRow(
              txn,
              env,
              relaySeq: seq,
              errorClass: cls,
              dispositionKind: cls,
              message: storeErr.message,
            );
            await txn.insert(
              'relay_operations',
              _operationRow(
                env,
                isLocal: 0,
                serverSeq: seq,
                seqSource: 'relay',
              ),
              conflictAlgorithm: ConflictAlgorithm.replace,
            );
            await txn.delete(
              'pending_dependency',
              where: 'envelope_id = ?',
              whereArgs: [id],
            );
          });
          dispositions.add((
            envelope: env,
            errorClass: cls,
            dispositionKind: cls,
            message: storeErr.message,
          ));
          progress = true;
        }
      }
      if (!progress) return;
    }
  }

  /// Deterministic batch apply — caller preflight-decrypts and
  /// preflight-validates every envelope in the fetch unit BEFORE calling this
  /// so validation/decrypt halts never apply a prefix of the fetch unit.
  Future<RemoteApplyBatchOutcome> applyBatch(
    List<OperationEnvelope> inputs, {
    required Map<String, int> seqs,
    int generation = 0,
  }) {
    for (final e in inputs) {
      validateRemoteEnvelopePreflight(e);
      if (!seqs.containsKey(e.id)) {
        throw ArgumentError(
          'applyBatch missing relay seq for envelope ${e.id}',
        );
      }
    }
    final indexed =
        [
          for (var i = 0; i < inputs.length; i++)
            (env: inputs[i], seq: seqs[inputs[i].id]!, index: i),
        ]..sort((a, b) {
          final bySeq = a.seq.compareTo(b.seq);
          return bySeq != 0 ? bySeq : a.env.id.compareTo(b.env.id);
        });

    return _mutex.run(() async {
      final rootDb = await _database.database;
      final appliers = RelayAppliers(_cache);
      final applied = <RemoteAppliedItem>[];
      final dispositions = <RemoteDispositionItem>[];
      final parkedIds = <String>[];

      for (final item in indexed) {
        final env = item.env;
        final seq = item.seq;
        final existingFlag = await _existingLocalFlag(rootDb, env.id);
        if (existingFlag != null) {
          // Already recorded locally (own echo): record relay confirmation
          // (is_local=0 + exact server_seq) without re-applying derived rows.
          if (existingFlag == 1) {
            await _markServerConfirmed(rootDb, env.id, seq);
          }
          continue;
        }
        try {
          late final bool didApply;
          await rootDb.transaction((txn) async {
            didApply = await runWithDatabaseExecutor(
              txn,
              () => _applyApplier(appliers, env),
            );
            await txn.insert(
              'relay_operations',
              _operationRow(
                env,
                isLocal: 0,
                serverSeq: seq,
                seqSource: 'relay',
              ),
              conflictAlgorithm: ConflictAlgorithm.replace,
            );
          });
          applied.add((envelope: env, changed: didApply, fromDrain: false));
          await _drainFixpointLocked(rootDb, applied, dispositions);
        } catch (e) {
          if (e is EnvelopeValidationError || e is! StoreError) rethrow;
          if (e is NodeNotFoundError) {
            await _upsertPending(rootDb, env, seq, e.message, generation);
            parkedIds.add(env.id);
          } else {
            final storeErr = e;
            final cls = dispositionErrorClass(storeErr);
            final message = storeErr.message;
            await rootDb.transaction((txn) async {
              await _insertQuarantineRow(
                txn,
                env,
                relaySeq: seq,
                errorClass: cls,
                dispositionKind: cls,
                message: message,
              );
              await txn.insert(
                'relay_operations',
                _operationRow(
                  env,
                  isLocal: 0,
                  serverSeq: seq,
                  seqSource: 'relay',
                ),
                conflictAlgorithm: ConflictAlgorithm.replace,
              );
              await txn.delete(
                'pending_dependency',
                where: 'envelope_id = ?',
                whereArgs: [env.id],
              );
            });
            dispositions.add((
              envelope: env,
              errorClass: cls,
              dispositionKind: cls,
              message: message,
            ));
          }
        }
      }
      return RemoteApplyBatchOutcome(
        applied: applied,
        dispositions: dispositions,
        parkedIds: parkedIds,
      );
    });
  }

  /// Explicit drain outside pull — serialized under the apply mutex.
  Future<
    ({
      List<RemoteAppliedItem> applied,
      List<RemoteDispositionItem> dispositions,
    })
  >
  drainPendingDependencies() => _mutex.run(() async {
    final rootDb = await _database.database;
    final applied = <RemoteAppliedItem>[];
    final dispositions = <RemoteDispositionItem>[];
    await _drainFixpointLocked(rootDb, applied, dispositions);
    return (applied: applied, dispositions: dispositions);
  });

  /// Generation-end drain + atomic terminalization of remaining parks to
  /// `not_found_unresolved` (pure function of relay prefix `1..H`).
  Future<RemoteFinalizeOutcome>
  finalizeRemoteGeneration() => _mutex.run(() async {
    final rootDb = await _database.database;
    final applied = <RemoteAppliedItem>[];
    final dispositions = <RemoteDispositionItem>[];
    await _drainFixpointLocked(rootDb, applied, dispositions);
    final drainedCount = applied.length;

    final remaining = await rootDb.rawQuery(
      'SELECT envelope_id, envelope_json, seq, last_error FROM pending_dependency ORDER BY seq ASC, envelope_id ASC',
    );
    var terminalized = 0;
    if (remaining.isNotEmpty) {
      await rootDb.transaction((txn) async {
        for (final row in remaining) {
          final env = OperationEnvelope.fromJson(
            (jsonDecode(row['envelope_json'] as String) as Map)
                .cast<String, dynamic>(),
          );
          final seq = (row['seq'] as num).toInt();
          if (await _existingLocalFlag(txn, env.id) == null) {
            final message =
                (row['last_error'] as String?) ??
                'unresolved dependency at generation head';
            await _insertQuarantineRow(
              txn,
              env,
              relaySeq: seq,
              errorClass: notFoundUnresolvedDisposition,
              dispositionKind: notFoundUnresolvedDisposition,
              message: message,
            );
            await txn.insert(
              'relay_operations',
              _operationRow(
                env,
                isLocal: 0,
                serverSeq: seq,
                seqSource: 'relay',
              ),
              conflictAlgorithm: ConflictAlgorithm.replace,
            );
            terminalized += 1;
            dispositions.add((
              envelope: env,
              errorClass: notFoundUnresolvedDisposition,
              dispositionKind: notFoundUnresolvedDisposition,
              message: message,
            ));
          }
        }
        await txn.delete('pending_dependency');
      });
    }
    return RemoteFinalizeOutcome(
      applied: applied,
      dispositions: dispositions,
      drainedCount: drainedCount,
      terminalizedCount: terminalized,
    );
  });
}
