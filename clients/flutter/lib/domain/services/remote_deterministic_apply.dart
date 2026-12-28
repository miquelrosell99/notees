import 'dart:async';
import 'dart:convert';

import 'package:sqflite_sqlcipher/sqflite.dart';

import '../../core/constants/system.dart';
import '../../data/local/app_database.dart';
import '../../data/repositories/node_cache_repository.dart';
import '../models/relay/operation_envelope.dart';
import '../models/relay/store_errors.dart';
import 'disposition_policy.dart';
import 'relay_appliers.dart';
import 'sync_metrics.dart';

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

class _ParkedDrainEntry {
  _ParkedDrainEntry({
    required this.envelopeId,
    required this.envelope,
    required this.seq,
    required this.lastError,
    required this.missingTargetId,
    required this.targetNodeId,
  });

  final String envelopeId;
  final OperationEnvelope envelope;
  final int seq;
  String lastError;
  String? missingTargetId;
  String? targetNodeId;
  bool skippedNow = false;
  bool removed = false;
}

class _DrainContext {
  bool initialized = false;
  List<_ParkedDrainEntry> entries = [];
  final Map<String, _ParkedDrainEntry> byId = {};
  final Map<String, Set<_ParkedDrainEntry>> byTarget = {};
  final Set<String> absentTargetIds = {};
  int skippedCount = 0;
  bool needsCompact = false;
  final Set<String> insertedCandidates = {};
}

/// Deterministic remote apply for Flutter's local projection (`@notees/store`
/// `Store.applyRemoteDeterministic` port):
/// - input envelopes sorted by relay `(seq, id)` and preflight-validated by
///   the caller BEFORE any store write (validation/decrypt halts never enter);
/// - bounded root-transaction chunks with per-envelope SAVEPOINTs (via
///   `rawQuery` so sqflite's `inTransaction` flag is never tripped), all
///   `_cache` statements joining the transaction through
///   [runWithDatabaseExecutor];
/// - `NodeNotFoundError` parks durably in `pending_dependency`;
/// - other non-validation `StoreError` dispositions into `quarantined_envelope`
///   plus `relay_operations` dedupe row;
/// - parked dependencies drain to fixpoint in `(seq, envelope_id)` order after
///   every clean apply, skipping rows whose primary target is still absent
///   (in-memory _DrainContext mirror — avoids re-selecting and re-decoding
///   every parked row after every envelope);
/// - `finalizeRemoteGeneration()` drains once more then terminalizes leftover
///   parks to `not_found_unresolved` in one transaction.
class RemoteDeterministicApplier {
  RemoteDeterministicApplier(this._database, this._cache, this._mutex);

  static const int defaultSubBatchSize = 100;
  static int _savepointCounter = 0;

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

  Future<bool> _applyApplier(
    RelayAppliers appliers,
    OperationEnvelope env, {
    Set<String>? knownAbsentObjectIds,
  }) async {
    try {
      return await appliers.apply(
        env,
        knownAbsentObjectIds: knownAbsentObjectIds,
      );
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

  Future<T> _withSavepoint<T>(
    DatabaseExecutor txn,
    Future<T> Function() body,
  ) async {
    final name = 'remote_sp_${++_savepointCounter}';
    await txn.rawUpdate('SAVEPOINT $name');
    try {
      final result = await body();
      await txn.rawUpdate('RELEASE SAVEPOINT $name');
      return result;
    } catch (_) {
      await txn.rawUpdate('ROLLBACK TO SAVEPOINT $name');
      await txn.rawUpdate('RELEASE SAVEPOINT $name');
      rethrow;
    }
  }

  void _noteNodeInsertCandidate(_DrainContext ctx, OperationEnvelope env) {
    final p = env.payload;
    if (env.opType == 'object.create' && p['objectId'] is String) {
      ctx.insertedCandidates.add(p['objectId'] as String);
    } else if ((env.opType == 'class.create' || env.opType == 'class.update') &&
        p['classId'] is String) {
      ctx.insertedCandidates.add(p['classId'] as String);
    } else if (env.opType == 'workspace.feature.set') {
      ctx.insertedCandidates.add(SystemClassUuids.task);
    }
  }

  String? _primaryTargetNodeIdOf(
    OperationEnvelope env,
    String? missingTargetId,
  ) {
    if (env.keyId != null || missingTargetId == null) return null;
    final p = env.payload;
    if (env.opType == 'object.update' ||
        env.opType == 'object.text.merge' ||
        env.opType == 'object.move') {
      return p['objectId'] == missingTargetId ? p['objectId'] as String? : null;
    }
    if (env.opType == 'card.review') {
      return p['cardId'] == missingTargetId ? p['cardId'] as String? : null;
    }
    return null;
  }

  void _syncDrainEntrySkipped(_DrainContext ctx, _ParkedDrainEntry entry) {
    final next =
        !entry.removed &&
        entry.targetNodeId != null &&
        ctx.absentTargetIds.contains(entry.targetNodeId);
    if (entry.skippedNow != next) {
      ctx.skippedCount += next ? 1 : -1;
      entry.skippedNow = next;
    }
  }

  void _setDrainEntryTarget(
    _DrainContext ctx,
    _ParkedDrainEntry entry,
    String? targetNodeId,
  ) {
    if (entry.targetNodeId != targetNodeId) {
      final oldTarget = entry.targetNodeId;
      if (oldTarget != null) {
        final set = ctx.byTarget[oldTarget];
        if (set != null) {
          set.remove(entry);
          if (set.isEmpty) ctx.byTarget.remove(oldTarget);
        }
      }
      entry.targetNodeId = targetNodeId;
      if (targetNodeId != null) {
        ctx.byTarget
            .putIfAbsent(targetNodeId, () => <_ParkedDrainEntry>{})
            .add(entry);
      }
    }
    _syncDrainEntrySkipped(ctx, entry);
  }

  void _addDrainEntry(_DrainContext ctx, _ParkedDrainEntry entry) {
    ctx.byId[entry.envelopeId] = entry;
    ctx.entries.add(entry);
    ctx.needsCompact = true;
    final target = entry.targetNodeId;
    if (target != null) {
      ctx.byTarget.putIfAbsent(target, () => <_ParkedDrainEntry>{}).add(entry);
    }
  }

  void _removeDrainEntry(_DrainContext ctx, _ParkedDrainEntry entry) {
    if (entry.removed) return;
    entry.removed = true;
    ctx.byId.remove(entry.envelopeId);
    ctx.needsCompact = true;
    if (entry.skippedNow) {
      entry.skippedNow = false;
      ctx.skippedCount -= 1;
    }
    final target = entry.targetNodeId;
    if (target != null) {
      final set = ctx.byTarget[target];
      if (set != null) {
        set.remove(entry);
        if (set.isEmpty) ctx.byTarget.remove(target);
      }
    }
  }

  Future<void> _refreshDrainTargetAbsence(
    DatabaseExecutor txn,
    _DrainContext ctx,
    String targetNodeId,
  ) async {
    final present = await txn.rawQuery(
      'SELECT 1 FROM node_cache WHERE uuid = ? LIMIT 1',
      [targetNodeId],
    );
    if (present.isNotEmpty) {
      ctx.absentTargetIds.remove(targetNodeId);
    } else {
      ctx.absentTargetIds.add(targetNodeId);
    }
    ctx.insertedCandidates.remove(targetNodeId);
    final affected = ctx.byTarget[targetNodeId];
    if (affected != null) {
      for (final entry in affected.toList()) {
        _syncDrainEntrySkipped(ctx, entry);
      }
    }
  }

  Future<void> _upsertParkedInDrainContext(
    DatabaseExecutor txn,
    _DrainContext ctx,
    OperationEnvelope env,
    int seq,
    String lastError,
    String? missingTargetId,
  ) async {
    var entry = ctx.byId[env.id];
    if (entry == null) {
      entry = _ParkedDrainEntry(
        envelopeId: env.id,
        envelope: env,
        seq: seq,
        lastError: lastError,
        missingTargetId: missingTargetId,
        targetNodeId: null,
      );
      _addDrainEntry(ctx, entry);
    } else {
      entry.lastError = lastError;
    }
    entry.missingTargetId = missingTargetId;
    _setDrainEntryTarget(
      ctx,
      entry,
      _primaryTargetNodeIdOf(env, missingTargetId),
    );
    final target = entry.targetNodeId;
    if (target != null) {
      await _refreshDrainTargetAbsence(txn, ctx, target);
    }
  }

  Future<void> _initDrainContext(
    DatabaseExecutor txn,
    _DrainContext ctx,
  ) async {
    SyncMetrics.instance.increment('drain.context_init');
    ctx.initialized = true;
    ctx.insertedCandidates.clear();
    final rows = await txn.rawQuery(
      'SELECT envelope_id, envelope_json, seq, missing_target_id, last_error '
      'FROM pending_dependency ORDER BY seq ASC, envelope_id ASC',
    );
    final candidateTargets = <String>{};
    for (final row in rows) {
      final env = OperationEnvelope.fromJson(
        (jsonDecode(row['envelope_json'] as String) as Map)
            .cast<String, dynamic>(),
      );
      final missing = row['missing_target_id'] as String?;
      final entry = _ParkedDrainEntry(
        envelopeId: row['envelope_id'] as String,
        envelope: env,
        seq: (row['seq'] as num).toInt(),
        lastError: (row['last_error'] as String?) ?? '',
        missingTargetId: missing,
        targetNodeId: _primaryTargetNodeIdOf(env, missing),
      );
      _addDrainEntry(ctx, entry);
      final target = entry.targetNodeId;
      if (target != null) candidateTargets.add(target);
    }
    final targets = candidateTargets.toList();
    final present = <String>{};
    for (var i = 0; i < targets.length; i += 400) {
      final end = i + 400 < targets.length ? i + 400 : targets.length;
      final batch = targets.sublist(i, end);
      final ph = List.filled(batch.length, '?').join(',');
      final found = await txn.rawQuery(
        'SELECT uuid FROM node_cache WHERE uuid IN ($ph)',
        batch,
      );
      for (final r in found) {
        present.add(r['uuid'] as String);
      }
    }
    for (final target in targets) {
      if (!present.contains(target)) ctx.absentTargetIds.add(target);
    }
    for (final entry in ctx.entries) {
      _syncDrainEntrySkipped(ctx, entry);
    }
  }

  void _compactDrainEntries(_DrainContext ctx) {
    if (!ctx.needsCompact) return;
    ctx.entries =
        [
          for (final entry in ctx.entries)
            if (!entry.removed) entry,
        ]..sort((a, b) {
          final bySeq = a.seq.compareTo(b.seq);
          return bySeq != 0 ? bySeq : a.envelopeId.compareTo(b.envelopeId);
        });
    ctx.needsCompact = false;
  }

  Future<void> _runDrainFixpointInTxn(
    DatabaseExecutor txn,
    _DrainContext ctx,
    RelayAppliers appliers,
    List<RemoteAppliedItem> applied,
    List<RemoteDispositionItem> dispositions, {
    List<Map<String, Object?>>? deferredOpRows,
  }) {
    final sw = Stopwatch()..start();
    return _runDrainBody(
      txn,
      ctx,
      appliers,
      applied,
      dispositions,
      deferredOpRows: deferredOpRows,
    ).whenComplete(() {
      sw.stop();
      SyncMetrics.instance.record('drain.fixpoint', sw.elapsedMicroseconds);
    });
  }

  Future<void> _runDrainBody(
    DatabaseExecutor txn,
    _DrainContext ctx,
    RelayAppliers appliers,
    List<RemoteAppliedItem> applied,
    List<RemoteDispositionItem> dispositions, {
    List<Map<String, Object?>>? deferredOpRows,
  }) async {
    Future<void> writeOpRow(OperationEnvelope env, int seq) async {
      final row = _operationRow(
        env,
        isLocal: 0,
        serverSeq: seq,
        seqSource: 'relay',
      );
      if (deferredOpRows != null) {
        deferredOpRows.add(row);
      } else {
        await txn.insert(
          'relay_operations',
          row,
          conflictAlgorithm: ConflictAlgorithm.replace,
        );
      }
    }

    if (!ctx.initialized) await _initDrainContext(txn, ctx);
    for (;;) {
      if (ctx.byId.isEmpty) return;
      if (ctx.skippedCount == ctx.byId.length) {
        var pendingTargetInsert = false;
        for (final id in ctx.insertedCandidates) {
          if (ctx.absentTargetIds.contains(id)) {
            pendingTargetInsert = true;
            break;
          }
        }
        if (!pendingTargetInsert) return;
      }
      _compactDrainEntries(ctx);
      var progress = false;
      for (final entry in ctx.entries) {
        if (entry.removed) continue;
        if (entry.skippedNow) {
          final target = entry.targetNodeId;
          if (target != null && ctx.insertedCandidates.contains(target)) {
            await _refreshDrainTargetAbsence(txn, ctx, target);
          }
          if (entry.skippedNow) continue;
        }
        final env = entry.envelope;
        final existingFlag = await _existingLocalFlag(txn, env.id);
        if (existingFlag != null) {
          if (existingFlag == 1) {
            await _markServerConfirmed(txn, env.id, entry.seq);
          }
          await txn.delete(
            'pending_dependency',
            where: 'envelope_id = ?',
            whereArgs: [env.id],
          );
          _removeDrainEntry(ctx, entry);
          progress = true;
          continue;
        }
        SyncMetrics.instance.increment('drain.attempts');
        try {
          final didApply = await _withSavepoint(txn, () async {
            final r = await runWithDatabaseExecutor(
              txn,
              () => _applyApplier(appliers, env),
            );
            await writeOpRow(env, entry.seq);
            return r;
          });
          await txn.delete(
            'pending_dependency',
            where: 'envelope_id = ?',
            whereArgs: [env.id],
          );
          _noteNodeInsertCandidate(ctx, env);
          NodeCacheRepository.noteBulkApplied();
          _removeDrainEntry(ctx, entry);
          applied.add((envelope: env, changed: didApply, fromDrain: true));
          progress = true;
        } catch (e) {
          if (e is EnvelopeValidationError || e is! StoreError) rethrow;
          if (e is NodeNotFoundError) {
            final miss = extractMissingTargetId(e.message);
            if (entry.lastError != e.message || entry.missingTargetId != miss) {
              await txn.update(
                'pending_dependency',
                {'last_error': e.message, 'missing_target_id': miss},
                where: 'envelope_id = ?',
                whereArgs: [env.id],
              );
              entry.lastError = e.message;
              entry.missingTargetId = miss;
              _setDrainEntryTarget(
                ctx,
                entry,
                _primaryTargetNodeIdOf(env, miss),
              );
              final target = entry.targetNodeId;
              if (target != null) {
                await _refreshDrainTargetAbsence(txn, ctx, target);
              }
            }
            continue;
          }
          final storeErr = e;
          final cls = dispositionErrorClass(storeErr);
          await _insertQuarantineRow(
            txn,
            env,
            relaySeq: entry.seq,
            errorClass: cls,
            dispositionKind: cls,
            message: storeErr.message,
          );
          await writeOpRow(env, entry.seq);
          await txn.delete(
            'pending_dependency',
            where: 'envelope_id = ?',
            whereArgs: [env.id],
          );
          _noteNodeInsertCandidate(ctx, env);
          NodeCacheRepository.noteBulkApplied();
          _removeDrainEntry(ctx, entry);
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
  /// Applies in bounded [subBatchSize] root transactions (default 100) with
  /// per-envelope SAVEPOINT atomicity and an event-loop yield between chunks.
  Future<RemoteApplyBatchOutcome> applyBatch(
    List<OperationEnvelope> inputs, {
    required Map<String, int> seqs,
    int generation = 0,
    int subBatchSize = defaultSubBatchSize,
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
      final drainCtx = _DrainContext();
      final chunkSize = subBatchSize > 0 ? subBatchSize : defaultSubBatchSize;

      for (var start = 0; start < indexed.length; start += chunkSize) {
        if (start > 0) await syncYieldEventLoop();
        final end = start + chunkSize < indexed.length
            ? start + chunkSize
            : indexed.length;
        final slice = indexed.sublist(start, end);
        await rootDb.transaction((txn) async {
          final chunkOpRows = <Map<String, Object?>>[];
          final existingFlags = <String, int>{};
          for (var i = 0; i < slice.length; i += 400) {
            final subEnd = i + 400 < slice.length ? i + 400 : slice.length;
            final ids = [for (var j = i; j < subEnd; j++) slice[j].env.id];
            final ph = ids.map((_) => '?').join(', ');
            final rows = await txn.rawQuery(
              'SELECT id, is_local FROM relay_operations WHERE id IN ($ph)',
              ids,
            );
            for (final r in rows) {
              existingFlags[r['id'] as String] =
                  (r['is_local'] as num?)?.toInt() ?? 0;
            }
          }
          final createCounts = <String, int>{};
          for (final item in slice) {
            if (item.env.opType == 'object.create') {
              final oid = item.env.payload['objectId'];
              if (oid is String) createCounts[oid] = (createCounts[oid] ?? 0) + 1;
            }
          }
          final createCandidates = [
            for (final entry in createCounts.entries)
              if (entry.value == 1) entry.key,
          ];
          final presentNodeIds = <String>{};
          for (var i = 0; i < createCandidates.length; i += 400) {
            final end = i + 400 < createCandidates.length ? i + 400 : createCandidates.length;
            final ids = createCandidates.sublist(i, end);
            final ph = ids.map((_) => '?').join(',');
            final rows = await txn.rawQuery(
              'SELECT uuid FROM node_cache WHERE uuid IN ($ph)',
              ids,
            );
            for (final r in rows) {
              presentNodeIds.add(r['uuid'] as String);
            }
          }
          final absentCreateIds = <String>{
            for (final id in createCandidates)
              if (!presentNodeIds.contains(id)) id,
          };
          for (final item in slice) {
            final env = item.env;
            final seq = item.seq;
            final existingFlag = existingFlags[env.id];
            if (existingFlag != null) {
              if (existingFlag == 1) {
                await _markServerConfirmed(txn, env.id, seq);
              }
              continue;
            }
            try {
              final didApply = await _withSavepoint(txn, () async {
                final r = await runWithDatabaseExecutor(
                  txn,
                  () => _applyApplier(
                    appliers,
                    env,
                    knownAbsentObjectIds: absentCreateIds,
                  ),
                );
                chunkOpRows.add(
                  _operationRow(
                    env,
                    isLocal: 0,
                    serverSeq: seq,
                    seqSource: 'relay',
                  ),
                );
                return r;
              });
              _noteNodeInsertCandidate(drainCtx, env);
              NodeCacheRepository.noteBulkApplied();
              SyncMetrics.instance.increment('apply.clean');
              applied.add((envelope: env, changed: didApply, fromDrain: false));
              await _runDrainFixpointInTxn(
                txn,
                drainCtx,
                appliers,
                applied,
                dispositions,
                deferredOpRows: chunkOpRows,
              );
            } catch (e) {
              if (e is EnvelopeValidationError || e is! StoreError) rethrow;
              if (e is NodeNotFoundError) {
                final missing = extractMissingTargetId(e.message);
                await _upsertPending(txn, env, seq, e.message, generation);
                parkedIds.add(env.id);
                SyncMetrics.instance.increment('apply.parked');
                if (drainCtx.initialized) {
                  await _upsertParkedInDrainContext(
                    txn,
                    drainCtx,
                    env,
                    seq,
                    e.message,
                    missing,
                  );
                }
              } else {
                final storeErr = e;
                final cls = dispositionErrorClass(storeErr);
                final message = storeErr.message;
                await _insertQuarantineRow(
                  txn,
                  env,
                  relaySeq: seq,
                  errorClass: cls,
                  dispositionKind: cls,
                  message: message,
                );
                chunkOpRows.add(
                  _operationRow(
                    env,
                    isLocal: 0,
                    serverSeq: seq,
                    seqSource: 'relay',
                  ),
                );
                await txn.delete(
                  'pending_dependency',
                  where: 'envelope_id = ?',
                  whereArgs: [env.id],
                );
                _noteNodeInsertCandidate(drainCtx, env);
                NodeCacheRepository.noteBulkApplied();
                dispositions.add((
                  envelope: env,
                  errorClass: cls,
                  dispositionKind: cls,
                  message: message,
                ));
              }
            }
          }
          if (chunkOpRows.isNotEmpty) {
            final rowBatch = txn.batch();
            for (final row in chunkOpRows) {
              rowBatch.insert(
                'relay_operations',
                row,
                conflictAlgorithm: ConflictAlgorithm.replace,
              );
            }
            await rowBatch.commit(noResult: true);
          }
        });
      }
      return RemoteApplyBatchOutcome(
        applied: applied,
        dispositions: dispositions,
        parkedIds: parkedIds,
      );
    });
  }

  /// Explicit drain outside pull — serialized under the apply mutex in one
  /// root transaction.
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
    await rootDb.transaction((txn) async {
      await _runDrainFixpointInTxn(
        txn,
        _DrainContext(),
        RelayAppliers(_cache),
        applied,
        dispositions,
      );
    });
    return (applied: applied, dispositions: dispositions);
  });

  /// Generation-end drain + atomic terminalization of remaining parks to
  /// `not_found_unresolved` (pure function of relay prefix `1..H`).
  Future<RemoteFinalizeOutcome>
  finalizeRemoteGeneration() => _mutex.run(() async {
    final rootDb = await _database.database;
    final applied = <RemoteAppliedItem>[];
    final dispositions = <RemoteDispositionItem>[];
    var terminalized = 0;
    await rootDb.transaction((txn) async {
      await _runDrainFixpointInTxn(
        txn,
        _DrainContext(),
        RelayAppliers(_cache),
        applied,
        dispositions,
      );
      final remaining = await txn.rawQuery(
        'SELECT envelope_id, envelope_json, seq, last_error FROM pending_dependency ORDER BY seq ASC, envelope_id ASC',
      );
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
            _operationRow(env, isLocal: 0, serverSeq: seq, seqSource: 'relay'),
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
      if (remaining.isNotEmpty) {
        await txn.delete('pending_dependency');
      }
    });
    return RemoteFinalizeOutcome(
      applied: applied,
      dispositions: dispositions,
      drainedCount: applied.length,
      terminalizedCount: terminalized,
    );
  });
}
