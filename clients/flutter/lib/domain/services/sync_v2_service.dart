import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:cryptography/cryptography.dart';
import 'package:dio/dio.dart';
import 'package:flutter/foundation.dart';
import 'package:path/path.dart' show join;
import 'package:path_provider/path_provider.dart';
import 'package:sqflite_sqlcipher/sqflite.dart';

import '../../core/constants/system.dart';
import '../../core/utils/ast_builder.dart';
import '../../core/utils/uuid7.dart';
import '../../data/local/app_database.dart';
import '../../data/local/canonical_snapshot.dart';
import '../../data/models/node.dart';
import '../../data/models/workflow_rule.dart';
import '../../data/repositories/node_cache_repository.dart';
import '../../data/repositories/relay_client.dart';
import '../../data/repositories/relay_outbox_repository.dart';
import '../../data/repositories/sync_lease_repository.dart';
import '../../data/repositories/relay_ws_client.dart';
import '../../data/repositories/sync_watermark_repository.dart';
import '../../data/repositories/workflow_rule_repository.dart';
import '../models/node_history_entry.dart';
import '../models/relay/hlc.dart';
import '../models/relay/operation_envelope.dart';
import '../models/relay/operation_payloads.dart';
import '../models/relay/payload_crypto.dart';
import '../models/relay/property_value_shapes.dart';
import '../models/relay/relay_requests.dart';
import '../models/relay/store_errors.dart';
import '../models/sync_v2.dart';
import './disposition_policy.dart';
import './hlc_clock.dart';
import './keyring_crypto.dart';
import './relay_appliers.dart';
import './remote_deterministic_apply.dart';
import './store_change_bus.dart';
import './sync_metrics.dart';
import './undo_capture.dart';
import './undo_journal.dart';
import './workflow_evaluator.dart';

/// Exception thrown when the sync protocol encounters an unrecoverable error.
class SyncV2Exception implements Exception {
  const SyncV2Exception(this.message);

  final String message;

  @override
  String toString() => 'SyncV2Exception: $message';
}

/// A destructive from-0 rebuild was refused because the relay log is pruned
/// (`PrunedRebuildSkippedError` in `@notees/sync`).
class PrunedRebuildSkippedException extends SyncV2Exception {
  const PrunedRebuildSkippedException(super.message);
}

typedef PresenceSender =
    bool Function({
      required String? nodeId,
      int? anchor,
      int? head,
      bool typing,
    });

/// Client-side relay sync orchestrator.
///
/// Keeps the same public surface as the old vector-clock sync service but
/// internally generates operation-relay envelopes and talks to
/// `/api/relay/v2/*` (WIRE.md).
class SyncV2Service {
  SyncV2Service({
    required AppDatabase database,
    required this.dio,
    required this._clientId,
    this.serverless = false,
    int? catchUpLimit,
    int? applySubBatchSize,
    int? snapshotChunkThreshold,
    int? snapshotPartSize,
    int? snapshotUploadLimit,
    int? snapshotCompactThreshold,
    int? snapshotSelfHealBehindOps,
    FutureOr<bool> Function()? autoUploadGate,
    this.snapshotUploadEnabled = true,
    int? snapshotUploadMinIntervalMs,
    int? snapshotUploadBehindOps,
    int Function()? now,
    this.onKeyEpochRotate,
    this.onDiagnostic,
    double Function()? outboxJitter,
    SyncLeaseRepository? leases,
  })  : _leases = leases ?? SyncLeaseRepository(database),
       _database = database,
       _catchUpLimit = catchUpLimit ?? 1000,
       _applySubBatchSize = applySubBatchSize ?? 100,
       _outbox = RelayOutboxRepository(database, jitter: outboxJitter),
       _watermarks = SyncWatermarkRepository(database),
       _cache = NodeCacheRepository(database),
       _clock = HlcClock(),
       _relay = RelayClient(dio: dio),
       _snapshotChunkThreshold = snapshotChunkThreshold ?? 48 * 1024 * 1024,
       _snapshotPartSize = snapshotPartSize ?? 64 * 1024 * 1024,
       _snapshotUploadLimit = snapshotUploadLimit ?? 256 * 1024 * 1024,
       _snapshotSelfHealBehindOps = snapshotSelfHealBehindOps ?? 10000,
       _snapshotUploadMinIntervalMs =
           snapshotUploadMinIntervalMs ?? snapshotUploadMinIntervalMsDefault,
       _snapshotUploadBehindOps =
           snapshotUploadBehindOps ?? snapshotUploadBehindOpsDefault,
       _now = now ?? (() => DateTime.now().millisecondsSinceEpoch),
       _autoUploadGate = autoUploadGate ?? _allowAutoUpload;

  final SyncLeaseRepository _leases;
  final AppDatabase _database;
  AppDatabase get database => _database;
  final RelayOutboxRepository _outbox;
  final SyncWatermarkRepository _watermarks;
  final NodeCacheRepository _cache;
  final HlcClock _clock;
  late final UndoJournal undoJournal = UndoJournal(apply: _applyUndoSpecs);
  bool _captureUndo = true;
  final RelayClient _relay;
  final Dio dio;
  final String _clientId;
  final int _catchUpLimit;
  final int _applySubBatchSize;
  final int _snapshotUploadMinIntervalMs;
  final int _snapshotUploadBehindOps;
  final int Function() _now;

  /// Optional catch-up progress listener, invoked once per catch-up page
  /// with the envelopes applied so far and the total expected
  /// (applied + the server's totalRemaining).
  void Function(SyncPullProgress progress)? onPullProgress;

  /// Fires once when a real pull flight starts (not on coalesced joins).
  void Function()? onPullActivityStart;

  /// Fires once after a pull flight (and its WS buffer drain) finishes.
  /// [error] is null on success. Awaited before [pull] returns.
  Future<void> Function({required Object? error})? onPullActivityEnd;

  /// Live non-count stage label (decrypting, importing, index rebuild).
  void Function(String stage)? onSyncStage;

  /// Optional snapshot-download progress listener (received bytes, total
  /// bytes when the server sent a content-length) — a first-sync restore
  /// downloads hundreds of MB, and the sync chrome shows real progress
  /// instead of a silent indeterminate wait.
  void Function(int received, int? total)? onSnapshotProgress;

  /// The number of outbox envelopes waiting to be pushed (the sync status
  /// surface's "changes waiting to send" count).
  Future<int> pendingOutboxCount() async {
    await _ensureOutboxReady();
    return _outbox.pendingCount();
  }

  /// Test hook: overrides the WS connector used by [startRealtime] so tests
  /// can script fake connections without a live socket.
  WsConnector? wsConnectorOverride;

  RelayWsClient? _ws;
  Future<void>? _pullFlight;
  bool get _pullInFlight => _pullFlight != null;
  final _wsBuffer = <_WsOpsFrame>[];
  bool _wsDraining = false;
  final AsyncMutex _remoteApplyMutex = AsyncMutex();
  late final RemoteDeterministicApplier _remoteApplier = RemoteDeterministicApplier(
    _database,
    _cache,
    _remoteApplyMutex,
  );
  late final WorkflowRuleRepository _workflowRuleRepository =
      WorkflowRuleRepository(dio: dio);
  WorkflowEvaluator? _workflowEvaluator;
  String? _workflowEvaluatorWorkspaceId;
  ({int at, List<WorkflowRule> rules})? _workflowRulesCache;
  Future<void> _workflowEvaluationTail = Future.value();
  bool _restoreInProgress = false;
  int? _lastObservedRestoreEpoch;
  int? _lastObservedHeadSeq;
  final _presence = StreamController<RemotePresence>.broadcast();

  /// Ephemeral remote carets, fanned out from the relay only.
  Stream<RemotePresence> get presence => _presence.stream;

  @visibleForTesting
  void emitPresenceForTest(RemotePresence presence) => _presence.add(presence);

  @visibleForTesting
  PresenceSender? presenceSenderOverride;

  bool sendPresence({
    required String? nodeId,
    int? anchor,
    int? head,
    bool typing = false,
  }) {
    final override = presenceSenderOverride;
    if (override != null) {
      return override(
        nodeId: nodeId,
        anchor: anchor,
        head: head,
        typing: typing,
      );
    }
    if (serverless) return false;
    return _ws?.sendPresence(
          nodeId: nodeId,
          anchor: anchor,
          head: head,
          typing: typing,
          deviceId: _clientId,
        ) ??
        false;
  }

  /// Bumped on every start/stop so a start whose workspace lookup finishes
  /// after a stop can no-op (start→stop→start is safe mid-flight).
  int _realtimeGeneration = 0;

  /// Frame-triggered work (hello pulls, buffer drains, acks) kicked off
  /// unawaited from the WS callbacks. [stopRealtime] waits for these so a
  /// stop (or logout/teardown) never leaves callbacks running against
  /// torn-down state.
  final _pendingWsWork = <Future<void>>[];

  /// Last realtime error (fail-loud framing, relay error frames, transport
  /// failures). Exposed for the sync-status surface; the client
  /// auto-reconnects transport failures, so this is informational.
  String? lastRealtimeError;

  final int _snapshotSelfHealBehindOps;
  bool _snapshotUnverifiedReported = false;
  bool _rebuildRequested = false;
  int _rebuildAttempts = 0;
  bool _prunedRebuildReported = false;

  /// Optional listener fired with [lastRealtimeError] on every WS error.
  void Function(String error)? onRealtimeError;

  /// Checkpoint upload switch (default on). Even when true, checkpoints only
  /// publish when `projectionHealth()` is `fresh` at head, `verifiedSeq >=
  /// cursorSeq`, zero unacknowledged local outbox, and zero remote quarantine
  /// or deferred rows — never from an incomplete or speculative store. Only
  /// affects snapshot publishing; push/pull/realtime never depend on it.
  bool snapshotUploadEnabled;

  /// Offline (local-only) mode: the service never talks to the network.
  /// [pull] is a no-op and [flush] applies pending outbox envelopes to the
  /// local cache instead of pushing them; the rows stay in the outbox so a
  /// later server attach flushes them through the normal path.
  final bool serverless;

  /// The authenticated user's uuid, used as the relay envelope actor id.
  /// Null until the auth layer wires in the signed-in user.
  String? _actorId;

  /// The workspace's raw E2EE key (memory-only, same threat model as the web
  /// client — never persisted). Non-null on every WIRE path: custody resolves
  /// or refuses loud before a server-attached sync runs (E2EE is the only
  /// mode — there is no locked/plaintext wire). Null only in the serverless
  /// local mode, where the log can still carry `$e` envelopes from a keyed
  /// session — replaying one without the key fails loud (never a silent
  /// skip).
  SecretKey? _workspaceKey;
  int _activeKeyEpoch = 0;
  KeyringCrypto? _keyringCrypto;

  /// Fired when an applied `workspace.key.rotate` marker names an epoch past
  /// the current keyring — the host refetches `/workspaces/:id/keys` and
  /// installs the fresh [keyringCrypto].
  void Function(int newEpoch, String reason)? onKeyEpochRotate;

  /// Optional sink for non-destructive sync diagnostics (the pruned-log
  /// verified-rebuild refusal; `@notees/sync` `callbacks.onDiagnostic`).
  void Function(Exception error)? onDiagnostic;

  /// Installs (or clears, with null — the lock-refusal and teardown arms)
  /// the workspace's E2EE key at the sync boundary: decrypt-before-apply at
  /// [_applyServerEnvelopes], encrypt-a-copy at [flush], snapshot
  /// seal/decrypt.
  set workspaceKey(SecretKey? key) {
    _workspaceKey = key;
    if (key == null) _keyringCrypto = null;
  }

  KeyringCrypto? get keyringCrypto => _keyringCrypto;

  /// Installs the full multi-epoch keyring (keeping [workspaceKey] pointed at
  /// the active epoch for streaming snapshot seal/open).
  set keyringCrypto(KeyringCrypto? value) {
    _keyringCrypto = value;
    if (value != null) {
      _workspaceKey = value.keyring.epochKeys[value.activeEpoch];
      _activeKeyEpoch = value.activeEpoch;
    }
  }

  /// The keyring epoch outgoing envelopes and checkpoints seal under.
  set activeKeyEpoch(int epoch) => _activeKeyEpoch = epoch;

  String get clientId => _clientId;

  /// The actor id stamped on produced envelopes: the authenticated user's
  /// uuid once known, otherwise the per-install device [clientId]. The web
  /// client uses the user's uuid from `/auth/me`; matching it keeps
  /// actor-keyed state (e.g. favorites) consistent across devices.
  String get actorId => _actorId ?? _clientId;

  /// Whether [actorId] is a real authenticated user id rather than the
  /// device client id fallback.
  bool get hasUserActor => _actorId != null;

  /// Wires the authenticated user's uuid in as the relay actor id. Called by
  /// the auth layer after login/session restore; pass `null` on logout.
  /// [clientId] remains the HLC device identity regardless.
  set actorId(String? value) => _actorId = value;

  /// Local derived cache populated by pull sync.
  NodeCacheRepository get cache => _cache;

  static const _workspaceIdKey = 'current_workspace_id';
  static const _pushChunkSize = 100;
  static int _tempFileCounter = 0;
  static int _nextTempStamp() => DateTime.now().microsecondsSinceEpoch * 1000 + (_tempFileCounter++ % 1000);

  final AsyncMutex _snapshotPipelineMutex = AsyncMutex();

  /// Minimum interval between automatic checkpoint uploads when the relay
  /// already has a checkpoint and the head has not moved by [snapshotUploadBehindOpsDefault]
  /// (`SNAPSHOT_UPLOAD_MIN_INTERVAL_MS` in `@notees/sync`).
  static const int snapshotUploadMinIntervalMsDefault = 6 * 60 * 60 * 1000;

  /// Escape op-count threshold for the checkpoint min-interval throttle.
  static const int snapshotUploadBehindOpsDefault = 50000;

  Future<void> setWorkspaceId(String workspaceId) async {
    final inFlight = _pullFlight;
    if (inFlight != null) {
      try {
        await inFlight;
      } catch (_) {}
    }
    await _workflowEvaluationTail;
    _workflowEvaluator?.reset();
    _workflowEvaluator = null;
    _workflowEvaluatorWorkspaceId = null;
    _workflowRulesCache = null;
    final db = await _database.database;
    await db.insert('sync_state', {
      'key': _workspaceIdKey,
      'value': workspaceId,
    }, conflictAlgorithm: ConflictAlgorithm.replace);
  }

  Future<String?> getWorkspaceId() async {
    final db = await _database.database;
    final rows = await db.query(
      'sync_state',
      columns: ['value'],
      where: 'key = ?',
      whereArgs: [_workspaceIdKey],
      limit: 1,
    );
    if (rows.isEmpty) return null;
    return rows.first['value'] as String?;
  }

  /// The applied relay cursor used to authenticate a share's source revision.
  Future<int> sourceRevision(String workspaceId) =>
      _watermarks.getCursorSeq(workspaceId);

  /// The current workspace's archived operations affecting [uuid], newest
  /// first. The local archive includes both applied relay and local operations,
  /// so reads and snapshot restores remain available offline.
  Future<List<NodeHistoryEntry>> nodeHistory(String uuid) async {
    final workspaceId = await getWorkspaceId();
    if (workspaceId == null) return const [];
    final db = await _database.database;
    final rows = await db.rawQuery(
      'SELECT rowid AS sequence, id, actor_id, hlc_physical, hlc_logical, '
      'op_type, payload, timestamp, is_local FROM relay_operations '
      'WHERE workspace_id = ? AND affected_node_ids LIKE ? '
      'ORDER BY hlc_physical DESC, hlc_logical DESC, rowid DESC',
      [workspaceId, '%"$uuid"%'],
    );
    return rows.map((row) {
      final rawPayload = jsonDecode(row['payload'] as String);
      if (rawPayload is! Map) {
        throw const FormatException('History payload is not an object');
      }
      return NodeHistoryEntry(
        id: row['id'] as String,
        sequence: row['sequence'] as int,
        actorId: row['actor_id'] as String,
        opType: row['op_type'] as String,
        payload: rawPayload.cast<String, dynamic>(),
        hlc: Hlc(
          physical: row['hlc_physical'] as int,
          logical: row['hlc_logical'] as int,
        ),
        timestamp: DateTime.parse(row['timestamp'] as String),
        isLocal: row['is_local'] as int == 1,
      );
    }).toList();
  }

  Future<List<NodeHistoryEntry>> propertyHistory(
    String nodeUuid,
    String propertySchemaId,
  ) async {
    const opTypes = {
      'property.set',
      'property.unset',
      'property.empty',
      'property.assign',
      'property.unassign',
    };
    final entries = await nodeHistory(nodeUuid);
    return entries
        .where(
          (entry) =>
              opTypes.contains(entry.opType) &&
              entry.payload['propertySchemaId'] == propertySchemaId,
        )
        .toList();
  }

  /// The local derived store changed (a batch applied or a snapshot
  /// restored): notify the change bus so live query views re-run
  /// (StoreChangeBus — the web workspace client's subscribe notify twin).
  bool _storeChangePendingAfterBulk = false;
  DateTime? _lastBulkStoreNotifyAt;
  int _pullStatusGen = 0;

  void _notifyStoreChanged() {
    if (NodeCacheRepository.inBulkReplay) {
      _storeChangePendingAfterBulk = true;
      // Bulk sub-batches commit their own transactions: let screens render
      // committed rows incrementally instead of skeletons until bulk close.
      final now = DateTime.now();
      final last = _lastBulkStoreNotifyAt;
      if (last == null ||
          now.difference(last) >= const Duration(milliseconds: 800)) {
        _lastBulkStoreNotifyAt = now;
        StoreChangeBus.instance.notify();
      }
      return;
    }
    StoreChangeBus.instance.notify();
  }

  void _emitPullProgress(int gen, {required int applied, required int total}) {
    if (gen != _pullStatusGen) return;
    onPullProgress?.call(SyncPullProgress(applied: applied, total: total));
  }

  WorkflowEvaluator _workflowEvaluatorFor(String workspaceId) {
    final existing = _workflowEvaluator;
    if (existing != null && _workflowEvaluatorWorkspaceId == workspaceId) {
      return existing;
    }
    final created = WorkflowEvaluator(
      database: _database,
      workspaceId: workspaceId,
      rules: _fetchWorkflowRules,
      writeActions: _writeWorkflowActions,
      makeEnvelope: ({
        required opType,
        required payload,
        required affectedNodeIds,
      }) => _buildEnvelope(
        opType: opType,
        payload: payload,
        affectedNodeIds: affectedNodeIds,
        client: rulesEngineClient,
      ),
      recordRun: (run) {
        unawaited(_postWorkflowRun(run));
      },
    );
    _workflowEvaluator = created;
    _workflowEvaluatorWorkspaceId = workspaceId;
    return created;
  }

  void invalidateWorkflowRuleCache() {
    _workflowRulesCache = null;
  }

  Future<List<WorkflowRule>> _fetchWorkflowRules() async {
    if (serverless) return const [];
    final cached = _workflowRulesCache;
    final now = DateTime.now().millisecondsSinceEpoch;
    if (cached != null && now - cached.at < 30000) return cached.rules;
    final rules = await _workflowRuleRepository.list();
    _workflowRulesCache = (at: now, rules: rules);
    return rules;
  }

  Future<Set<String>> _writeWorkflowActions(
    List<OperationEnvelope> envelopes,
  ) async {
    for (final envelope in envelopes) {
      OperationPayloads.validatePayload(envelope.opType, envelope.payload);
      await _outbox.enqueue(envelope);
    }
    if (envelopes.isNotEmpty) {
      await _applyAndRecordLocal(envelopes);
    }
    final report = await flushDetailed();
    final acknowledged = report.acknowledgedIds.toSet();
    return envelopes
        .map((envelope) => envelope.id)
        .where(acknowledged.contains)
        .toSet();
  }

  Future<void> _postWorkflowRun(WorkflowEvaluationRun run) async {
    try {
      await _workflowRuleRepository.recordRuns(run.ruleId, [run.toJson()]);
    } catch (_) {}
  }

  void _scheduleWorkflowEvaluation(List<OperationEnvelope> envelopes) {
    if (serverless || envelopes.isEmpty) return;
    final previous = _workflowEvaluationTail;
    _workflowEvaluationTail = () async {
      try {
        await previous;
        final workspaceId = envelopes.first.workspaceId;
        await _workflowEvaluatorFor(workspaceId).evaluate(envelopes);
      } catch (error) {
        debugPrint('SyncV2Service: workflow evaluation skipped: $error');
      }
    }();
  }

  @visibleForTesting
  Future<void> settleWorkflowEvaluations() => _workflowEvaluationTail;

  /// Opens one relay page without advancing the workspace's normal sync cursor.
  /// Shared-space mirroring keeps its own independent cursor.
  Future<({List<OperationEnvelope> envelopes, int? nextCursor})>
      catchUpOpenedForMirror(int afterSeq) async {
    final workspaceId = await getWorkspaceId();
    if (workspaceId == null) {
      throw const SyncV2Exception('No workspace configured');
    }
    final page = await _relay.catchUp(
      workspaceId: workspaceId,
      afterSeq: afterSeq,
    );
    return (
      envelopes: await _decryptWireForApply(page.envelopes),
      nextCursor: page.nextAfterSeq ?? afterSeq,
    );
  }

  /// Submits a converted envelope directly. The durable mirror queue retains
  /// it until the relay acknowledges it; only then is it applied locally.
  Future<void> submitOpenedEnvelopeForMirror(OperationEnvelope envelope) async {
    final workspaceId = await getWorkspaceId();
    if (workspaceId == null || envelope.workspaceId != workspaceId) {
      throw SyncV2Exception(
        'mirrored envelope targets ${envelope.workspaceId}, expected $workspaceId',
      );
    }
    final key = _workspaceKey;
    if (key == null) {
      throw StateError('mirrored submission requires the workspace key');
    }
    final keyring = _keyringCrypto;
    final wire = keyring != null
        ? await keyring.encryptEnvelope(envelope)
        : await encryptEnvelope(key, envelope, keyEpoch: _activeKeyEpoch);
    await _relay.pushBatch([wire], actorId: envelope.actorId);
    await RelayAppliers(_cache).apply(envelope);
    await _recordOperations([envelope], isLocal: true);
    _notifyStoreChanged();
  }

  /// Reads a single node from the local cache, if available.
  Future<Node?> getCachedNode(String uuid) => _cache.getByUuid(uuid);

  /// Enqueues a new operation as a relay envelope in the local outbox and
  /// applies it to the derived cache immediately — local-first, the TS
  /// engine's `enqueue` parity: the UI reflects the write right away, even
  /// offline, while the outbox row stays pending until the server acks.
  ///
  /// A typed applier failure ([StoreError]) is FAIL-LOUD (the interactive
  /// write path): the durable outbox row is recorded `failed` /
  /// `local_guard` (a transient class that never quarantines — the guard is
  /// often a not-yet-arrived dependency) and the error RETHROWS to the
  /// caller — never a silently unapplied "successful" write.
  Future<OperationIntent> enqueue({
    required String type,
    required String nodeUuid,
    String? parentUuid,
    String? afterUuid,
    String? beforeUuid,
    int? newIndex,
    List<Map<String, dynamic>>? contentAst,
    String? name,
    String? classUuid,
    String? tagUuid,
    List<String>? classUuids,
    List<String>? tagUuids,
    bool? isDeleted,
    Map<String, dynamic>? properties,
    String? propertyUuid,
    dynamic propertyValue,
    String? completionId,
    String? completionStatus,
    String? completedAt,
    String? scheduledDate,
    String? deadlineDate,
    bool isPage = false,
    bool isTask = false,
    bool isDaily = false,
    bool isMonthly = false,
    bool isYearly = false,
    List<String>? favoriteNodeUuids,
  }) async {
    final workspaceId = await getWorkspaceId();
    if (workspaceId == null) {
      throw const SyncV2Exception('No workspace configured');
    }

    // Guard: an op that would miss a field the op registry requires (null
    // content, or a missing property/tag/class target) is rejected by the
    // relay with 422 and would sit in the quarantine forever. Skip it
    // instead and surface via the log.
    final producesNullContent =
        (type == 'update_content' && contentAst == null) ||
        (type == 'update_node' && name == null) ||
        (type == 'set_property' && propertyUuid == null) ||
        ((type == 'add_tag' || type == 'remove_tag') && tagUuid == null) ||
        ((type == 'add_class' || type == 'remove_class') && classUuid == null);
    if (producesNullContent) {
      debugPrint(
        'SyncV2Service: skipping $type for $nodeUuid with null content '
        '(would be rejected by the server)',
      );
      return OperationIntent(
        type: type,
        clientId: _clientId,
        seq: 0,
        nodeUuid: nodeUuid,
      );
    }

    final op = OperationIntent(
      type: type,
      clientId: _clientId,
      seq: 0,
      nodeUuid: nodeUuid,
      parentUuid: parentUuid,
      afterUuid: afterUuid,
      beforeUuid: beforeUuid,
      newIndex: newIndex,
      contentAst: contentAst,
      name: name,
      classUuid: classUuid,
      tagUuid: tagUuid,
      classUuids: classUuids,
      tagUuids: tagUuids,
      isDeleted: isDeleted,
      properties: properties,
      propertyUuid: propertyUuid,
      propertyValue: propertyValue,
      completionId: completionId,
      completionStatus: completionStatus,
      completedAt: completedAt,
      scheduledDate: scheduledDate,
      deadlineDate: deadlineDate,
      isPage: isPage,
      isTask: isTask,
      isDaily: isDaily,
      isMonthly: isMonthly,
      isYearly: isYearly,
      favoriteNodeUuids: favoriteNodeUuids,
    );
    // Owner rule (web `unassignClass` parity): authored values that
    // merely MIRROR the schema's global default (schema-level since the
    // ) carry no user
    // data — the user never put anything in that property. Sweep them with
    // explicit property.unset envelopes (enqueued BEFORE the membership
    // remove so they apply first — every client converges); values that
    // differ from the default survive, marked unbound. Edge recorded in the
    // web port: a value explicitly set TO the default is indistinguishable
    // without a provenance flag.
    if (type == 'remove_class') {
      await _sweepDefaultMirrors(nodeUuid: nodeUuid, classId: classUuid!);
    }
    final envelope = await _intentToEnvelope(op, workspaceId);
    final undoEntry = await _captureUndoEntry(envelope);
    // The durable outbox row lands first: an apply-time crash can never lose
    // the write. The local echo rides right behind it.
    await _outbox.enqueue(envelope);
    await _applyAndRecordLocal([envelope]);
    if (undoEntry != null) undoJournal.record(undoEntry);
    return op;
  }

  Future<void> emitLocalBatch({
    required String verb,
    required List<UndoOpSpec> ops,
    String? coalesceKey,
  }) async {
    if (ops.isEmpty) return;
    final undo = <UndoOpSpec>[];
    final redo = <UndoOpSpec>[];
    final affected = <String>{};
    var invertible = false;
    final built = <OperationEnvelope>[];
    for (final op in ops) {
      final envelope = await _buildEnvelope(
        opType: op.opType,
        payload: op.payload,
        affectedNodeIds: op.affectedNodeIds,
      );
      final inverse = await invertEnvelope(envelope, _cache);
      if (inverse != null) {
        invertible = true;
        undo.insertAll(0, inverse.undo);
        redo.addAll(inverse.redo);
      }
      await _outbox.enqueue(envelope);
      built.add(envelope);
      affected.addAll(op.affectedNodeIds);
    }
    if (built.isNotEmpty) await _applyAndRecordLocal(built);
    if (invertible) {
      undoJournal.record(
        UndoEntry(
          verb: verb,
          at: DateTime.now(),
          undo: undo,
          redo: redo,
          affectedNodeIds: affected.toList(),
          coalesceKey: coalesceKey,
        ),
      );
    }
  }

  /// The enqueue-time local echo: applies locally produced envelopes to the
  /// derived cache and records them as locally applied — WITHOUT touching
  /// the push watermark (that advances only when the server acks, in
  /// [_applyLocalAndRecord]). Each envelope's apply + record runs in one
  /// executor transaction with one change notification per batch.
  ///
  /// Fail-loud local guard authoring (the interactive write path): a
  /// [StoreError] from the local applier is recorded on the durable outbox
  /// row (`failed` / `local_guard` — a transient class that never
  /// quarantines; the guard is often a not-yet-arrived dependency) and then
  /// RETHROWN to the caller — a local echo failure is never swallowed into a
  /// silently unapplied "successful" write. The write intent itself survives
  /// in the outbox and the next flush pushes it (the relay ack path re-applies
  /// with its own bookkeeping guards).
  Future<void> _applyAndRecordLocal(List<OperationEnvelope> envelopes) async {
    if (envelopes.isEmpty) return;
    await _remoteApplyMutex.run(() async {
      final appliers = RelayAppliers(_cache);
      final db = await _database.executor;
      var appliedAny = false;
      for (final envelope in envelopes) {
        try {
          await db.runExecutorTransaction((txn) async {
            await runWithDatabaseExecutor(txn, () async {
              await appliers.apply(envelope);
              await _recordOperations(
                [envelope],
                isLocal: true,
                seqSource: 'local',
              );
            });
          });
          appliedAny = true;
        } on StoreError catch (e) {
          await _outbox.markLocalGuardFailed(envelope.id, e.toString());
          rethrow;
        }
      }
      if (appliedAny) _notifyStoreChanged();
    });
  }

  /// The default-mirror sweep: for every binding of [classId] whose SCHEMA
  /// carries a non-null default (the default is SCHEMA-level since the owner
  /// ruling — one global default per property, whatever class
  /// binds it; see [NodeCacheRepository.classPropertyDefaultsOf]), unset the
  /// node's authored rows whose value JSON-text equals the default's
  /// JSON-text (web `unassignClass` parity — a non-string default compares
  /// by its decoded JSON text, no decodeDefault re-encode quirk). PG5 rows
  /// unset by element id (writer-minted uuid), positional rows by idx.
  Future<void> _sweepDefaultMirrors({
    required String nodeUuid,
    required String classId,
  }) async {
    // Web `unassignClass` parity: nothing to sweep (or unassign) when the
    // node does not carry the class.
    final carried = await _cache.nodeClassIdsOf(nodeUuid);
    if (carried == null || !carried.contains(classId)) return;
    final bindings = await _cache.classPropertyDefaultsOf(classId);
    if (bindings.isEmpty) return;
    final authored = (await _cache.getEffectiveProperties(
      nodeUuid,
    )).where((row) => row.source == 'authored');
    for (final binding in bindings) {
      final defaultJson = jsonEncode(binding.defaultValue);
      for (final row in authored) {
        if (row.propertySchemaId != binding.propertySchemaId) continue;
        if (jsonEncode(row.value) != defaultJson) continue;
        final payload = <String, dynamic>{
          'objectId': nodeUuid,
          'propertySchemaId': binding.propertySchemaId,
        };
        if (isUuidLike(row.elementId)) {
          payload['elementId'] = row.elementId;
        } else {
          payload['idx'] = row.idx;
        }
        OperationPayloads.validatePayload('property.unset', payload);
        final envelope = await _buildEnvelope(
          opType: 'property.unset',
          payload: payload,
          affectedNodeIds: [nodeUuid],
        );
        await _outbox.enqueue(envelope);
      }
    }
  }

  /// Sends pending outbox envelopes to the relay, returning error strings
  /// for callers that only need errors (local-first UI surfaces). Coalesces
  /// concurrent callers onto one serialized flight; never throws on relay
  /// rejection — inspect [flushDetailed] for real acknowledged/pending ids.
  Future<List<String>> flush() async => (await flushDetailed()).errors;

  /// Detailed outbox flush: real relay-acknowledged envelope ids, remaining
  /// unacknowledged non-quarantined ids, and outbox quarantined ids (separate
  /// from remote materialization quarantine). Concurrent callers share the
  /// active flight and ensure a pass after their arrival.
  Future<OutboxFlushReport> flushDetailed() async {
    final existing = _flushFlight;
    if (existing != null) {
      _flushAgain = true;
      return existing;
    }
    final flight = _runFlushLoop();
    _flushFlight = flight;
    try {
      return await flight;
    } finally {
      if (identical(_flushFlight, flight)) _flushFlight = null;
    }
  }

  Future<OutboxFlushReport>? _flushFlight;
  bool _flushAgain = false;
  bool get _flushInFlight => _flushFlight != null;
  Future<void>? _outboxLeaseRecovery;

  Future<void> _ensureOutboxReady() =>
      _outboxLeaseRecovery ??= _outbox.recoverInFlightLeases();

  /// One independent sync cycle: push and pull always both run (push failure
  /// never skips pull, push error never hides pull error), reporting both
  /// outcomes explicitly on the returned record.
  ///
  /// Foreground sync activity refreshes the S5 mutual-exclusion lease, so a
  /// Workmanager background isolate holding a run sees its fence invalidate
  /// and stops before the next DB-writing phase.
  Future<Object?>? _coordinatedCycleFlight;

  /// Refreshes the foreground sync lease best-effort.
  Future<void> refreshForegroundLease() async {
    try {
      await _leases.refreshForeground();
    } on Object {
      // Lease refresh is advisory — a broken lease table must never block sync.
    }
  }

  /// Single-flight scheduler shared by foreground lifecycle/connectivity
  /// triggers, `syncCycle`, and background queue/asset drains: concurrent
  /// callers coalesce onto one active flight instead of duplicating work.
  Future<T> runCoordinatedCycle<T>(
    Future<T> Function() body, {
    bool refreshLease = true,
  }) async {
    final existing = _coordinatedCycleFlight;
    if (existing != null) {
      final value = await existing;
      if (value is T) return value;
      // Different result type on the shared cycle slot: never cast another
      // cycle's result — run after the joined flight has completed.
      if (refreshLease) await refreshForegroundLease();
      return await body();
    }
    final future = () async {
      if (refreshLease) await refreshForegroundLease();
      return await body();
    }();
    _coordinatedCycleFlight = future;
    try {
      return await future;
    } finally {
      if (identical(_coordinatedCycleFlight, future)) {
        _coordinatedCycleFlight = null;
      }
    }
  }

  Future<SyncV2CycleResult> syncCycle() => runCoordinatedCycle(() async {
    OutboxFlushReport pushReport;
    try {
      pushReport = await flushDetailed();
    } on Object catch (e) {
      debugPrint('SyncV2Service: flushDetailed threw unexpectedly: $e');
      pushReport = OutboxFlushReport(
        errors: [e.toString()],
        acknowledgedIds: const [],
        pendingIds: await _outbox.envelopeIdsByState(const ['pending', 'failed', 'in_flight']),
        quarantinedIds: await _outbox.envelopeIdsByState(const ['quarantined']),
        attemptedCount: 0,
      );
    }
    String? pullError;
    try {
      await pull();
    } on Object catch (e) {
      pullError = e.toString();
    }
    int? cursorSeq;
    try {
      final ws = await getWorkspaceId();
      if (ws != null) cursorSeq = await _watermarks.getCursorSeq(ws);
    } on Object {
      // Cursor read best-effort for status reporting only.
    }
    return (
      pullSuccess: pullError == null,
      pullError: pullError,
      push: pushReport,
      cursorSeq: cursorSeq,
    );
  });

  Future<OutboxFlushReport> _runFlushLoop() async {
    await _ensureOutboxReady();
    final errors = <String>[];
    final ackedIds = <String>{};
    var attempted = 0;
    var passes = 0;
    var transientStopped = false;

    do {
      _flushAgain = false;
      final pending = await _outbox.pending();
      if (pending.isEmpty) break;
      attempted += pending.length;

      if (serverless) {
        await _flushServerless(pending);
        break;
      }

      // Contiguous `keyId` runs in outbox causal order (`created_at, id`),
      // bounded by `_pushChunkSize` — never filtering non-contiguous matches
      // out of a window and never splitting one `keyId` run across chunks.
      for (var i = 0; i < pending.length;) {
        final firstKeyId = pending[i].envelope.keyId;
        var end = i + 1;
        while (end < pending.length &&
            end - i < _pushChunkSize &&
            pending[end].envelope.keyId == firstKeyId) {
          end += 1;
        }
        final chunk = pending.sublist(i, end);
        i = end;
        final stopRound = await _sendOutboxChunkBisected(
          chunk,
          errors: errors,
          ackedIds: ackedIds,
        );
        if (stopRound) {
          // First transient failure stops the round: chunk N+1 never
          // overtakes failed chunk N. Release any unsent leases.
          transientStopped = true;
          await _outbox.recoverInFlightLeases();
          break;
        }
      }
      passes += 1;
    } while (!transientStopped &&
        (_flushAgain || (await _outbox.pending()).isNotEmpty) &&
        passes < 50);

    if (!NodeCacheRepository.inBulkReplay && await _cache.shouldReindexSearch()) {
      onSyncStage?.call('Building search index…');
      await _cache.reindexAll();
    }

    final pendingIds = await _outbox.envelopeIdsByState(const ['pending', 'failed', 'in_flight']);
    final quarantinedIds = await _outbox.envelopeIdsByState(const ['quarantined']);
    return OutboxFlushReport(
      errors: List<String>.unmodifiable(errors),
      acknowledgedIds: List<String>.unmodifiable(ackedIds),
      pendingIds: pendingIds,
      quarantinedIds: quarantinedIds,
      attemptedCount: attempted,
    );
  }

  /// Sends one chunk; on deterministic non-auth/non-429/non-408 4xx recursively
  /// bisects in order, quarantining ONLY individually rejected singletons and
  /// returning `false` when isolation completed. On first transient failure
  /// (network/timeout/5xx/429/auth/custody) marks retry and returns `true` to
  /// abort the round immediately. Never throws on relay errors.
  Future<bool> _sendOutboxChunkBisected(
    List<PendingRelayEnvelope> chunk, {
    required List<String> errors,
    required Set<String> ackedIds,
  }) async {
    final ids = chunk.map((p) => p.id).toList();
    final envelopes = chunk.map((p) => p.envelope).toList();
    final envelopeIds = envelopes.map((e) => e.id).toList();
    await _outbox.markInFlight(ids);

    var sealed = false;
    try {
      final keyring = _keyringCrypto;
      if (_workspaceKey == null && keyring == null) {
        throw StateError('workspace key unavailable for push (E2EE is the only mode)');
      }
      // Encrypt a COPY at push boundary — fresh IV per attempt allowed since
      // relay dedupes on clear envelope `id`.
      final wireEnvelopes = await Future.wait(
        envelopes.map(
          (e) => keyring != null
              ? keyring.encryptEnvelope(e)
              : encryptEnvelope(_workspaceKey!, e, keyEpoch: _activeKeyEpoch),
        ),
      );
      sealed = true;
      final firstKeyId = envelopes.first.keyId;
      await _relay.pushBatch(
        wireEnvelopes,
        actorId: envelopes.first.actorId,
        writeCapability: firstKeyId != null
            ? keyring?.keyring.writeCapabilityFor(firstKeyId)
            : null,
      );
      // Whole-chunk 200 acks every envelope id (server omits duplicate ids
      // from savedIds, but already-persisted ids ARE acknowledged).
      await _outbox.markAcknowledged(ids);
      try {
        await _applyLocalAndRecord(envelopes);
      } on Object catch (localErr) {
        // Relay already durably accepted: local re-echo bookkeeping must never
        // quarantine or resurrect an acknowledged outbox row.
        debugPrint('SyncV2Service: post-ack local record skipped: $localErr');
      }
      ackedIds.addAll(envelopeIds);
      return false;
    } on Object catch (e) {
      String message;
      if (e is DioException) {
        final wireError = RelayWireError.tryParse(e);
        message = wireError != null
            ? '${wireError.code}: ${wireError.message}'
            : (e.message ?? 'Relay push failed');
        if (wireError?.code == 'idempotency_replay') {
          await _outbox.markAcknowledged(ids);
          try {
            await _applyLocalAndRecord(envelopes);
          } on Object catch (localErr) {
            debugPrint('SyncV2Service: replay-echo local record skipped: $localErr');
          }
          ackedIds.addAll(envelopeIds);
          return false;
        }
      } else if (!sealed) {
        message = 'push without a workspace key (${e.toString()})';
      } else {
        message = e.toString();
      }

      final classification = sealed
          ? classifyOutboxPushError(e)
          : const OutboxErrorClassification(
              errorClass: OutboxErrorClasses.custodyUnavailable,
              deterministic: false,
            );

      if (classification.deterministic) {
        if (chunk.length > 1) {
          final mid = chunk.length ~/ 2;
          final stopFirst = await _sendOutboxChunkBisected(
            chunk.sublist(0, mid),
            errors: errors,
            ackedIds: ackedIds,
          );
          if (stopFirst) return true;
          return _sendOutboxChunkBisected(
            chunk.sublist(mid),
            errors: errors,
            ackedIds: ackedIds,
          );
        }
        await _outbox.markQuarantined(
          ids,
          message,
          errorClass: classification.errorClass,
        );
        debugPrint('SyncV2Service: quarantining outbox singleton ${envelopeIds.first}: $message');
        errors.add(message);
        return false;
      }

      for (final p in chunk) {
        await _outbox.markRetry(
          id: p.id,
          error: message,
          errorClass: classification.errorClass,
          retryAfter: classification.retryAfter,
        );
      }
      errors.add(message);
      return true;
    }
  }

  /// Post-ack bookkeeping: local envelopes were already applied at enqueue
  /// (`_applyAndRecordLocal`), so an already-recorded id skips derived reapply
  /// and only advances push watermark / acknowledgement bookkeeping. Rows
  /// missing their local echo (legacy outbox rows) still repair through the
  /// local applier once.
  Future<void> _applyLocalAndRecord(List<OperationEnvelope> envelopes) async {
    if (envelopes.isEmpty) return;
    final db = await _database.executor;
    final recordedIds = <String>{};
    for (var i = 0; i < envelopes.length; i += 400) {
      final end = i + 400 < envelopes.length ? i + 400 : envelopes.length;
      final slice = envelopes.sublist(i, end);
      final ph = slice.map((_) => '?').join(', ');
      final rows = await db.rawQuery(
        'SELECT id FROM relay_operations WHERE id IN ($ph)',
        [for (final e in slice) e.id],
      );
      for (final r in rows) {
        recordedIds.add(r['id'] as String);
      }
    }
    final missing = [
      for (final e in envelopes)
        if (!recordedIds.contains(e.id)) e,
    ];
    if (missing.isNotEmpty) {
      await _remoteApplyMutex.run(() async {
        final appliers = RelayAppliers(_cache);
        for (final envelope in missing) {
          await appliers.apply(envelope);
        }
      });
      await _recordOperations(missing, isLocal: true);
      _notifyStoreChanged();
    }
    if (recordedIds.isNotEmpty) {
      SyncMetrics.instance.increment('outbox.ack_skipped_reapply', recordedIds.length);
    }
    await _updatePushWatermark(envelopes);
  }

  /// Pulls server-side relay envelopes since the last pull and applies them
  /// to the local node cache.
  ///
  /// Catch-up is driven by the server-assigned seq cursor persisted in
  /// `sync_watermark.cursor_seq`; the HLC watermark is only kept for
  /// snapshot-freshness decisions and for advancing the local HLC clock used
  /// when producing new operations. `restoreEpoch` changes wipe the derived
  /// state and resync from seq 0 (pending outbox ops survive and are
  /// re-pushed after the catch-up, mirroring the TS engine's park/resync).
  /// Per-page progress is reported through [onPullProgress]. After a
  /// successful pull the service best-effort auto-uploads a client snapshot
  /// when the web-parity gates pass ([_maybeAutoUploadSnapshot]).
  Future<void> pull({bool ignoreSnapshot = false}) {
    if (serverless) return Future.value();
    // Coalesce concurrent callers (workspace-entry, connectivity/lifecycle,
    // pull-to-refresh, WS-hello) onto ONE flight: every caller awaits the
    // same pull instead of returning early while a background pull runs.
    final inFlight = _pullFlight;
    if (inFlight != null) return inFlight;
    final flight = _runPull(ignoreSnapshot: ignoreSnapshot);
    _pullFlight = flight;
    return flight;
  }

  Future<void> _runPull({bool ignoreSnapshot = false}) async {
    final gen = ++_pullStatusGen;
    onPullActivityStart?.call();
    Object? failure;
    try {
      final workspaceId = await getWorkspaceId();
      if (workspaceId == null) return;
      final pulled = await _pullGeneration(workspaceId, requeuePending: true, ignoreSnapshot: ignoreSnapshot);
      await _maybeAutoUploadSnapshot(pulled.meta);
      if (_rebuildRequested) {
        onSyncStage?.call('Verifying local copy…');
        await runVerifiedRebuild();
      }
    } catch (e) {
      failure = e;
      rethrow;
    } finally {
      _pullFlight = null;
      // Frames buffered while catch-up ran apply now; id-dedupe makes the
      // overlap harmless.
      try {
        await _drainWsBuffer();
      } finally {
        if (gen == _pullStatusGen) {
          await onPullActivityEnd?.call(error: failure);
        }
      }
    }
  }

  /// One pull generation: snapshot probe/restore + the seq catch-up pages.
  /// Returns the server snapshot metadata probed at the start and the
  /// received HLC watermark after the catch-up (the auto-upload gates).
  Future<({LatestSnapshotResponse meta, Hlc received})> _pullGeneration(
    String workspaceId, {
    required bool requeuePending,
    bool ignoreSnapshot = false,
    int depth = 0,
  }) {
    return _withBulkReplayWindow(
      workspaceId,
      () => _pullGenerationBody(
        workspaceId,
        requeuePending: requeuePending,
        ignoreSnapshot: ignoreSnapshot,
        depth: depth,
      ),
    );
  }

  Future<T> _withBulkReplayWindow<T>(
    String workspaceId,
    Future<T> Function() body,
  ) async {
    final cursorSeq = await _watermarks.getCursorSeq(workspaceId);
    final verifiedSeq = await _watermarks.getVerifiedSeq(workspaceId);
    final openWindow = cursorSeq == 0 &&
        verifiedSeq == 0 &&
        !NodeCacheRepository.inBulkReplay;
    if (!openWindow) return await body();

    final rootDb = await _database.database;
    await _cache.beginBulkReplay(rootDb);
    var closed = false;
    Future<void> closeWindow() async {
      if (closed) return;
      closed = true;
      onSyncStage?.call('Building search index…');
      final sw = Stopwatch()..start();
      await _cache.endBulkReplay(rootDb);
      SyncMetrics.instance.record('bulk.index_rebuild', sw.elapsedMicroseconds);
      if (_storeChangePendingAfterBulk) {
        _storeChangePendingAfterBulk = false;
        StoreChangeBus.instance.notify();
      }
    }

    try {
      final result = await body();
      await closeWindow();
      return result;
    } finally {
      await closeWindow();
    }
  }

  Future<({LatestSnapshotResponse meta, Hlc received})> _pullGenerationBody(
    String workspaceId, {
    required bool requeuePending,
    bool ignoreSnapshot = false,
    int depth = 0,
  }) async {
    final snapshot = await SyncMetrics.instance.measure(
      'snapshot.meta',
      () => _relay.latestSnapshot(workspaceId),
    );
    _lastObservedRestoreEpoch = snapshot.restoreEpoch;
    if (snapshot.latestSeq != null) {
      final ls = snapshot.latestSeq!;
      if (_lastObservedHeadSeq == null || ls > _lastObservedHeadSeq!) {
        _lastObservedHeadSeq = ls;
      }
    }
    var localEpoch = await _watermarks.getRestoreEpoch(workspaceId);

    var resynced = false;
    if (snapshot.restoreEpoch != localEpoch) {
      // Server restored/rebuilt: park unsent ops (the outbox survives the
      // wipe), drop the derived state, and resync from seq 0.
      _restoreInProgress = true;
      try {
        await _cache.clear();
      } finally {
        _restoreInProgress = false;
      }
      await _watermarks.resetWorkspace(workspaceId);
      await _watermarks.setReceived(
        workspaceId,
        const Hlc(physical: 0, logical: 0),
        restoreEpoch: snapshot.restoreEpoch,
        cursorSeq: 0,
      );
      localEpoch = snapshot.restoreEpoch;
      resynced = true;
    }

    // If the class or property-schema cache is empty (e.g. after a schema
    // migration that added the tables), force a fresh snapshot restore so
    // metadata gets populated.
    if (await _cache.classCacheCount() == 0 ||
        await _cache.propertySchemaCacheCount() == 0) {
      await _watermarks.resetWorkspace(workspaceId);
    }

    if (await _watermarks.getRebuildPending(workspaceId) &&
        !snapshot.isServerLogComplete) {
      await _watermarks.setRebuildPending(workspaceId, false);
      _rebuildRequested = false;
      _reportPrunedRebuildSkipped(snapshot);
    }
    final cursorAtGenerationStart = await _watermarks.getCursorSeq(workspaceId);
    final replaying =
        depth > 0 ||
        resynced ||
        await _watermarks.getRebuildPending(workspaceId);
    var suppressWorkflows = replaying || cursorAtGenerationStart == 0;

    var cursorSeq = await _watermarks.getCursorSeq(workspaceId);
    var verifiedSeq = await _watermarks.getVerifiedSeq(workspaceId);
    var lastReceived =
        await _watermarks.getReceived(workspaceId) ??
        const Hlc(physical: 0, logical: 0);
    final relayLatestSeq = snapshot.latestSeq;
    if (relayLatestSeq != null && relayLatestSeq < cursorSeq) {
      throw SyncV2Exception(
        'relay log head (seq $relayLatestSeq) is behind this device\'s '
        'cursor (seq $cursorSeq) with restoreEpoch $localEpoch unchanged — '
        'the relay log was rewound without bumping restoreEpoch. Refusing to '
        'report a false sync; bump restoreEpoch on the relay so clients wipe '
        'and resync.',
      );
    }
    // Snapshot freshness by server seq (WIRE.md v4): restore only when the
    // checkpoint's upToSeq beats the local seq cursor.
    final snapshotIsNewer =
        !ignoreSnapshot &&
        !await _watermarks.getRebuildPending(workspaceId) &&
        snapshot.hasSnapshot &&
        (snapshot.upToSeq ?? 0) > cursorSeq;
    // The blob is fetched only when the metadata probe says the snapshot is
    // worth restoring — `GET /relay/v2/snapshot` is metadata-only, so
    // the probe stays cheap on large workspaces. The download/decrypt/restore
    // pipeline is file-based (first-sync snapshots are hundreds of MB — the
    // blob is never held whole in RAM beyond the single-shot decrypt's
    // ciphertext + plaintext buffers).
    if (snapshotIsNewer) {
      // sync-engine.ts parity: a checkpoint refusal (pre-canonical or
      // unsupported storeSchemaVersion) is fatal ONLY on a pruned log, where
      // the checkpoint may hold the only surviving pre-prune state. On a
      // complete log the checkpoint is a disposable shortcut — skip the
      // restore and let the contiguous catch-up replay below rebuild from
      // the log (then re-publish a canonical checkpoint on the next upload).
      String? checkpointRefusal;
      if (snapshot.storeSchemaVersion == null ||
          snapshot.storeSchemaVersion != canonicalSnapshotFormatVersion) {
        checkpointRefusal = snapshot.storeSchemaVersion == null
            ? 'pre-canonical checkpoint (no storeSchemaVersion)'
            : 'unsupported storeSchemaVersion ${snapshot.storeSchemaVersion} (supported: $canonicalSnapshotFormatVersion)';
      }
      if (checkpointRefusal != null) {
        // sync-engine.ts parity: a refused checkpoint contributes nothing —
        // even on a pruned log, pre-prune state is unrecoverable either way
        // when the only checkpoint covering it cannot be read. Skip the
        // restore and let the catch-up replay rebuild whatever the log still
        // serves (tail-only when pruned; the meta + this diagnostic say so).
        if (!snapshot.isServerLogComplete) {
          debugPrint(
            'SyncV2Service: checkpoint refused ($checkpointRefusal) — the log is PRUNED; the rebuild will be TAIL-ONLY (pre-prune history unrecoverable)',
          );
        } else {
          debugPrint(
            'SyncV2Service: checkpoint refused ($checkpointRefusal) — rebuilding from the log instead',
          );
        }
      }
      final tempDir = await getTemporaryDirectory();
      final stamp = _nextTempStamp();
      final sealedPath = join(tempDir.path, 'notees_snapshot_$stamp.sealed');
      final plainPath = join(tempDir.path, 'notees_snapshot_$stamp.db');
      if (checkpointRefusal == null) {
        try {
          await SyncMetrics.instance.measure('snapshot.download', () => _relay.downloadSnapshotData(
            workspaceId: workspaceId,
            destinationPath: sealedPath,
            onProgress: (received, total) =>
                onSnapshotProgress?.call(received, total),
          ));
          final length = await File(sealedPath).length();
          if (length == 0) {
            // Nothing stored after all — behave as if the blob were absent
            // (catch-up below runs from the durable cursor).
          } else {
            // The restore contract (WIRE.md `sealed`): the client decrypts and
            // restores ONLY a `sealed: true` blob (a decrypt failure is real
            // corruption — `decryptSnapshotOrThrow` parity). A plaintext
            // (`sealed: false`) snapshot is refused loud — never restored and
            // never skipped into a from-scratch replay of a pruned log.
            if (snapshot.sealed != true) {
              throw SyncV2Exception(
                'relay served a plaintext (sealed=false) snapshot on an E2EE '
                'workspace — refusing to restore or skip',
              );
            }
            if (_workspaceKey == null) {
              throw StateError(
                'sealed snapshot without a workspace key (E2EE is the only mode)',
              );
            }
            onSyncStage?.call('Decrypting checkpoint…');
            try {
              final snapshotKey =
                  _keyringCrypto?.keyring.epochKeys[snapshot.keyEpoch] ??
                  _workspaceKey!;
              await SyncMetrics.instance.measure('snapshot.decrypt', () => decryptBytesToFile(snapshotKey, sealedPath, plainPath));
            } on SecretBoxAuthenticationError catch (e) {
              throw SyncV2Exception(
                'snapshot decryption failed: wrong workspace key or '
                'corrupted snapshot ($e)',
              );
            } on FormatException catch (e) {
              throw SyncV2Exception(
                'snapshot decryption failed: malformed sealed snapshot ($e)',
              );
            }
            // The sealed bytes are no longer needed — drop them BEFORE the
            // restore so the peak stays ~2× the snapshot (ciphertext buffer
            // + plaintext buffer), not 3×.
            try {
              await File(sealedPath).delete();
            } catch (_) {
              // Best-effort; the finally cleanup retries.
            }

            onSyncStage?.call('Verifying checkpoint…');
            final rejection = await SyncMetrics.instance.measure(
              'snapshot.preflight',
              () => _snapshotImageRejectionReason(plainPath, snapshot.storeSchemaVersion),
            );
            if (rejection != null) {
              debugPrint(
                'SyncV2Service: checkpoint refused ($rejection) — rebuilding from the log instead',
              );
            } else {
              onSyncStage?.call('Importing checkpoint…');
              _restoreInProgress = true;
              var restored = false;
              try {
                await _cache.restoreFromSnapshotFile(plainPath, workspaceId);
                suppressWorkflows = true;
                restored = true;
              } catch (e) {
                // ImportCanonicalSnapshot runs in one transaction: a failed
                // restore rolls back cleanly. Fall back to full log replay
                // from the existing cursor instead of aborting pull with an
                // empty local store and permanent skeletons.
                debugPrint(
                  'SyncV2Service: checkpoint restore failed ($e) — replaying from the log instead',
                );
              } finally {
                _restoreInProgress = false;
              }
              if (restored) {
                _notifyStoreChanged();
                cursorSeq = snapshot.upToSeq ?? 0;
                // The restored image is upstream trust: its bytes may lag the
                // watermark they claim, so content stays unverified until a full
                // local replay (the upload gate in _maybeAutoUploadSnapshot).
                verifiedSeq = 0;
                await _watermarks.setVerifiedSeq(workspaceId, 0);
                await _watermarks.setReceived(
                  workspaceId,
                  lastReceived,
                  restoreEpoch: snapshot.restoreEpoch,
                  cursorSeq: cursorSeq,
                );
              }
            }
          }
        } finally {
          for (final path in [sealedPath, plainPath]) {
            try {
              final file = File(path);
              if (await file.exists()) await file.delete();
            } catch (_) {
              // Best-effort cleanup.
            }
          }
        }
      }
    }

    var maxHlc = lastReceived;
    var appliedOps = 0;
    var processedOps = 0;
    final pullGen = _pullStatusGen;

    // Pre-v4 relay migration archive (sync-engine.ts parity): any member
    // client (existing or brand new) holding the workspace key decrypts the
    // archived pre-v4 envelopes locally (legacy `<id>.<workspaceId>` AAD) and
    // applies them from its cursor up to legacyMaxSeq, then publishes a fresh
    // v4 checkpoint in `_maybeAutoUploadSnapshot` which clears the server
    // archive for every future device. Devices whose cursor already covers
    // legacyMaxSeq skip this entirely.
    if (snapshot.legacyEnvelopeCount > 0 && snapshot.legacyMaxSeq > cursorSeq) {
      while (true) {
        final legacyPage = await _relay.catchUpLegacy(
          workspaceId: workspaceId,
          afterSeq: cursorSeq,
          limit: _catchUpLimit,
        );
        if (legacyPage.envelopes.isNotEmpty) {
          final opened = await _decryptLegacyForApply(legacyPage.envelopes);
          for (final e in opened) {
            validateRemoteEnvelopePreflight(e);
          }
          final legacySeqs = <String, int>{
            for (var i = 0; i < opened.length; i++) opened[i].id: legacyPage.envelopes[i].seq,
          };
          final stats = await _applyRemoteBatchDeterministic(
            opened,
            seqs: legacySeqs,
            replay: suppressWorkflows,
          );
          appliedOps += stats.applied;
          if (stats.maxHlc.compareTo(maxHlc) > 0) maxHlc = stats.maxHlc;
        }
        onPullProgress?.call(
          SyncPullProgress(
            applied: appliedOps,
            total: appliedOps + legacyPage.totalRemaining,
          ),
        );
        final next = legacyPage.nextAfterSeq;
        if (next != null && next > cursorSeq) {
          final pageStart = cursorSeq;
          cursorSeq = next;
          if (verifiedSeq >= pageStart &&
              await _remoteApplier.remoteQuarantinedCount() == 0 &&
              await _remoteApplier.countPendingDependenciesUpTo(cursorSeq) == 0) {
            verifiedSeq = cursorSeq;
            await _watermarks.setVerifiedSeq(workspaceId, verifiedSeq);
          }
        }
        if (_lastObservedHeadSeq == null || cursorSeq > _lastObservedHeadSeq!) {
          _lastObservedHeadSeq = cursorSeq;
        }
        await _watermarks.setReceived(
          workspaceId,
          maxHlc,
          restoreEpoch: localEpoch,
          cursorSeq: cursorSeq,
        );
        if (!legacyPage.hasMore || next == null) break;
      }
    }

    // Apply and persist the cursor page by page: whole-page preflight
    // (decrypt + payload/envelope validation) completes BEFORE any store
    // write of the page, so a decrypt/validation halt leaves cursor at the
    // page start and applies ZERO envelopes of the failing page. Sub-batches
    // (`_applySubBatchSize`) only chunk store apply transactions of already
    // validated plaintext and never change semantic outcomes.
    final catchUpStartCursor = cursorSeq;
    final catchUpStartVerified = verifiedSeq;
    while (true) {
      final response = await _relay.catchUp(
        workspaceId: workspaceId,
        afterSeq: cursorSeq,
        limit: _catchUpLimit,
      );
      _lastObservedRestoreEpoch = response.restoreEpoch;
      if (response.restoreEpoch != localEpoch) {
        // The server restored mid-pull: wipe and run one fresh generation.
        if (depth >= 1) {
          throw const SyncV2Exception(
            'restoreEpoch changed repeatedly during pull',
          );
        }
        return _pullGeneration(
          workspaceId,
          requeuePending: requeuePending,
          depth: depth + 1,
        );
      }
      if (response.envelopes.isNotEmpty) {
        final List<OperationEnvelope> plainPage;
        try {
          plainPage = await SyncMetrics.instance.measure(
            'page.decrypt',
            () => _decryptWireForApply(response.envelopes),
            items: response.envelopes.length,
          );
        } on SecretBoxAuthenticationError catch (e) {
          throw RemotePullHaltException('decrypt_failed', 'envelope decryption failed: $e');
        } on FormatException catch (e) {
          throw RemotePullHaltException('decrypt_failed', 'sealed envelope open failed: $e');
        }
        final swValidate = Stopwatch()..start();
        for (final e in plainPage) {
          validateRemoteEnvelopePreflight(e);
        }
        SyncMetrics.instance.record('page.validate', swValidate.elapsedMicroseconds, items: plainPage.length);
        final pageSeqs = <String, int>{
          for (var i = 0; i < plainPage.length; i++)
            plainPage[i].id: response.seqs[response.envelopes[i].id] ?? (cursorSeq + 1 + i),
        };
        final subSize = _applySubBatchSize > 1 ? _applySubBatchSize : plainPage.length;
        var doneInPage = 0;
        for (var start = 0; start < plainPage.length; start += subSize) {
          if (start > 0) await syncYieldEventLoop();
          final end = start + subSize < plainPage.length ? start + subSize : plainPage.length;
          final subPlain = plainPage.sublist(start, end);
          final subSeqs = <String, int>{
            for (final e in subPlain) e.id: pageSeqs[e.id]!,
          };
          final stats = await SyncMetrics.instance.measure(
            'page.apply',
            () => _applyRemoteBatchDeterministic(
              subPlain,
              seqs: subSeqs,
              replay: suppressWorkflows,
            ),
            items: subPlain.length,
          );
          appliedOps += stats.applied;
          if (stats.maxHlc.compareTo(maxHlc) > 0) maxHlc = stats.maxHlc;
          doneInPage += subPlain.length;
          _emitPullProgress(
            pullGen,
            applied: processedOps + doneInPage,
            total: processedOps + response.totalRemaining,
          );
        }
        processedOps += doneInPage;
      }
      if (response.envelopes.isEmpty) {
        _emitPullProgress(
          pullGen,
          applied: processedOps,
          total: processedOps + response.totalRemaining,
        );
      }
      final next = response.nextAfterSeq;
      if (next != null && next > cursorSeq) {
        final pageStart = cursorSeq;
        cursorSeq = next;
        if (verifiedSeq >= pageStart &&
            await _remoteApplier.remoteQuarantinedCount() == 0 &&
            await _remoteApplier.countPendingDependenciesUpTo(cursorSeq) == 0) {
          verifiedSeq = cursorSeq;
          await _watermarks.setVerifiedSeq(workspaceId, verifiedSeq);
        }
        if (_lastObservedHeadSeq == null || cursorSeq > _lastObservedHeadSeq!) {
          _lastObservedHeadSeq = cursorSeq;
        }
      }
      await _watermarks.setReceived(
        workspaceId,
        maxHlc,
        restoreEpoch: localEpoch,
        cursorSeq: cursorSeq,
      );
      if (!response.hasMore || next == null) break;
      await syncYieldEventLoop();
    }
    _clock.update(maxHlc);

    // Generation-end drain + terminalization at achieved head H, BEFORE
    // buffered WS frames and BEFORE any checkpoint upload decision.
    final fin = await _remoteApplier.finalizeRemoteGeneration();
    for (final item in fin.applied) {
      if (item.envelope.hlc.compareTo(maxHlc) > 0) maxHlc = item.envelope.hlc;
      if (item.changed && item.envelope.opType == 'workspace.key.rotate') {
        _notifyKeyRotate(item.envelope);
      }
    }
    if (fin.applied.any((a) => a.changed)) {
      _notifyStoreChanged();
    }
    if (fin.dispositions.isNotEmpty) {
      debugPrint(
        'SyncV2Service: ${fin.dispositions.length} remote disposition(s) recorded — projection not clean at head',
      );
    }

    if ((replaying || catchUpStartVerified >= catchUpStartCursor) &&
        verifiedSeq < cursorSeq &&
        await _remoteApplier.remoteQuarantinedCount() == 0 &&
        await _remoteApplier.pendingDependencyCount() == 0) {
      verifiedSeq = cursorSeq;
      await _watermarks.setVerifiedSeq(workspaceId, verifiedSeq);
    }
    if (await _watermarks.getRebuildPending(workspaceId) &&
        verifiedSeq >= cursorSeq) {
      await _watermarks.setRebuildPending(workspaceId, false);
    }

    if (!NodeCacheRepository.inBulkReplay && await _cache.shouldReindexSearch()) {
      await _cache.reindexAll();
    }

    if (resynced && requeuePending) {
      // The outbox survived the wipe: push the parked local ops, then pull
      // once more to fold their echoes into the rebuilt state.
      await flush();
      return _pullGeneration(workspaceId, requeuePending: false, depth: depth);
    }
    return (meta: snapshot, received: maxHlc);
  }

  void _notifyKeyRotate(OperationEnvelope envelope) {
    final newEpoch = envelope.payload['newEpoch'];
    final currentEpoch = _keyringCrypto?.activeEpoch ?? _activeKeyEpoch;
    if (newEpoch is int && newEpoch > currentEpoch) {
      onKeyEpochRotate?.call(
        newEpoch,
        envelope.payload['reason'] as String? ?? 'manual',
      );
    }
  }

  /// Applies already-preflighted plaintext remote envelopes through
  /// [RemoteDeterministicApplier] (shared by catch-up, legacy, and WS paths).
  Future<_ApplyStats> _applyRemoteBatchDeterministic(
    List<OperationEnvelope> plain, {
    required Map<String, int> seqs,
    bool advanceCursor = false,
    bool replay = false,
  }) async {
    if (plain.isEmpty) {
      return (applied: 0, maxHlc: const Hlc(physical: 0, logical: 0));
    }
    final generation = await _watermarks.getRestoreEpoch(plain.first.workspaceId);
    final out = await _remoteApplier.applyBatch(
      plain,
      seqs: seqs,
      generation: generation,
    );
    var maxHlc = const Hlc(physical: 0, logical: 0);
    for (final e in plain) {
      if (e.hlc.compareTo(maxHlc) > 0) maxHlc = e.hlc;
    }
    var changedCount = 0;
    for (final item in out.applied) {
      if (item.changed) {
        changedCount++;
        if (item.envelope.opType == 'workspace.key.rotate') {
          _notifyKeyRotate(item.envelope);
        }
      }
    }
    if (changedCount > 0 || out.dispositions.isNotEmpty) {
      _notifyStoreChanged();
    }
    if (out.dispositions.isNotEmpty) {
      debugPrint(
        'SyncV2Service: ${out.dispositions.length} remote envelope(s) dispositioned deterministically',
      );
    }

    if (advanceCursor) {
      final workspaceId = plain.first.workspaceId;
      final priorCursor = await _watermarks.getCursorSeq(workspaceId);
      var maxSeq = priorCursor;
      var minNewSeq = 0x7fffffff;
      for (final e in plain) {
        final s = seqs[e.id];
        if (s == null) continue;
        if (s > maxSeq) maxSeq = s;
        if (s > priorCursor && s < minNewSeq) minNewSeq = s;
      }
      if (maxSeq > priorCursor) {
        final localEpoch = await _watermarks.getRestoreEpoch(workspaceId);
        await _watermarks.setReceived(
          workspaceId,
          maxHlc,
          restoreEpoch: localEpoch,
          cursorSeq: maxSeq,
        );
        final verified = await _watermarks.getVerifiedSeq(workspaceId);
        if (minNewSeq <= verified + 1 &&
            verified < maxSeq &&
            await _remoteApplier.remoteQuarantinedCount() == 0 &&
            await _remoteApplier.pendingDependencyCount() == 0) {
          await _watermarks.setVerifiedSeq(workspaceId, maxSeq);
        }
        if (_lastObservedHeadSeq == null || maxSeq > _lastObservedHeadSeq!) {
          _lastObservedHeadSeq = maxSeq;
        }
      }
    }
    if (!replay) {
      _scheduleWorkflowEvaluation([
        for (final item in out.applied)
          if (item.changed) item.envelope,
      ]);
    }
    _clock.update(maxHlc);
    return (applied: changedCount, maxHlc: maxHlc);
  }

  /// Preflight a decrypted snapshot SQLite image before restoring: rejects
  /// non-SQLite blobs and unversioned (PRAGMA user_version = 0) partial images
  /// so omitted tables can never silently wipe local semantic rows.
  Future<String?> _snapshotImageRejectionReason(
    String plainPath,
    int? storeSchemaVersion,
  ) async {
    final raf = await File(plainPath).open();
    try {
      final header = await raf.read(100);
      final headerReason = canonicalHeaderRejectionReason(header, storeSchemaVersion);
      if (headerReason != null) return headerReason;
    } finally {
      await raf.close();
    }
    Database? db;
    try {
      db = await NodeCacheRepository.snapshotDbOpener(plainPath);
      return await verifyCanonicalConnection(db);
    } catch (error) {
      return 'cannot read canonical snapshot manifest: $error';
    } finally {
      await db?.close();
    }
  }

  /// The E2EE boundary (the single decrypt chokepoint), shared by live
  /// wire apply ([fromWire] = true) and the local archive rebuild
  /// ([fromWire] = false). On the wire, a keyed session refuses plaintext
  /// envelopes loud; `$e` envelopes decrypt before the appliers see them (a
  /// decrypt failure is real corruption and throws). The local archive holds
  /// this device's own plaintext rows alongside `$e` rows, so rebuild opens
  /// `$e` rows and passes local plaintext rows through. A null key is only
  /// the serverless local mode; a sealed envelope there fails loud.
  Future<List<OperationEnvelope>> _decryptWireForApply(
    List<WireEnvelope> envelopes,
  ) async {
    final key = _workspaceKey;
    if (key == null) {
      throw StateError(
        'sealed envelope in a keyless local session — open the workspace '
        'with its key to replay the sealed log',
      );
    }
    final keyring = _keyringCrypto;
    final out = <OperationEnvelope>[];
    const chunk = 64;
    for (var start = 0; start < envelopes.length; start += chunk) {
      if (start > 0) await syncYieldEventLoop();
      final end = start + chunk < envelopes.length ? start + chunk : envelopes.length;
      final slice = envelopes.sublist(start, end);
      out.addAll(await Future.wait(
        keyring != null
            ? slice.map((e) => keyring.decryptEnvelope(e))
            : slice.map((e) => decryptEnvelope(key, e)),
      ));
    }
    return out;
  }

  /// Opens archived pre-v4 rows from `POST /legacy-catch-up` under the legacy
  /// `<id>.<workspaceId>` AAD before they enter the shared apply path.
  Future<List<OperationEnvelope>> _decryptLegacyForApply(
    List<LegacyCatchUpEntry> entries,
  ) async {
    final key = _workspaceKey;
    if (key == null) {
      throw StateError(
        'archived pre-v4 envelopes in a keyless local session — open the '
        'workspace with its key to import pre-upgrade history',
      );
    }
    final keyring = _keyringCrypto;
    if (keyring != null) {
      return Future.wait(entries.map((e) => keyring.decryptLegacyEnvelope(e)));
    }
    return Future.wait(entries.map((e) => decryptLegacyEnvelope(key, e)));
  }

  /// Local-archive replay ([rebuildLocalDerivedState]): rows recorded by this
  /// device are plaintext [OperationEnvelope]s; any raw `$e` archive row opens
  /// under custody (and fails loud when keyless).
  Future<List<OperationEnvelope>> _decryptForApply(
    List<OperationEnvelope> envelopes, {
    bool fromWire = false,
  }) async {
    if (envelopes.every((e) => !e.payload.containsKey(r'$e'))) {
      return envelopes;
    }
    final key = _workspaceKey;
    if (key == null) {
      throw StateError(
        'encrypted envelope in a keyless local session — open the workspace '
        'with its key to replay the sealed log',
      );
    }
    return Future.wait(
      envelopes.map(
        (e) => e.payload.containsKey(r'$e')
            ? decryptEnvelope(key, e.toWireStub())
            : Future.value(e),
      ),
    );
  }

  // --- local-first derived rebuild (mobile ahead of web) ---------------------

  bool _rebuildInFlight = false;

  /// Rebuilds the derived state from the durable local envelope archive —
  /// fully offline, no relay/dio involvement. Mobile goes beyond the web
  /// client here: the web has no local archive and no manual rebuild (its
  /// rebuild is the restoreEpoch server round-trip); this replays the local
  /// `relay_operations` log (server ops in recorded `server_seq` order, then
  /// local/`legacy_unknown` rows in HLC order) through the
  /// same appliers live apply uses, so a keyed session decrypts `$e`
  /// payloads through the normal custody path.
  ///
  /// Semantics:
  ///  - Watermarks are PRESERVED: they describe server cursors / the
  ///    received HLC, independent of the derived tables, and the archive
  ///    holds exactly the applied ops — so cursorSeq / receivedHlc stay
  ///    correct after the replay.
  ///  - Archive rows are replayed WITHOUT the applied-id dedupe (the
  ///    dedupe table IS the archive — a fresh replay must not skip) and
  ///    without re-recording (the rows already exist).
  ///  - Applier-level [StoreError]s skip the op with a log, exactly like
  ///    live apply (the row stays; the archive is the authority).
  ///  - A mid-replay failure propagates with the store left cleared — the
  ///    operation is idempotent, so re-running finishes the job.
  ///  - Refuses to run while a pull/flush/rebuild is in flight.
  ///
  /// Returns the number of archive envelopes replayed.
  Future<int> rebuildLocalDerivedState() async {
    if (_pullInFlight || _flushInFlight || _rebuildInFlight) {
      throw StateError(
        'Sync is busy (a pull, flush, or rebuild is running) — try again '
        'in a moment',
      );
    }
    final workspaceId = await getWorkspaceId();
    if (workspaceId == null) return 0;
    _rebuildInFlight = true;
    var replayed = 0;
    try {
      await _cache.clear();
      final archive = await _operationsArchive(workspaceId);
      final appliers = RelayAppliers(_cache);
      // Replay in bounded batches (the archive is unbounded; per-envelope
      // apply + indexing rides the existing applier path — the repo has no
      // bulk window and this slice does not invent one).
      const batchSize = 400;
      for (var start = 0; start < archive.length; start += batchSize) {
        final end = start + batchSize < archive.length
            ? start + batchSize
            : archive.length;
        final batch = archive
            .sublist(start, end)
            .map(_envelopeFromRow)
            .toList(growable: false);
        for (final envelope in await _decryptForApply(batch, fromWire: false)) {
          try {
            await appliers.apply(envelope);
            replayed++;
          } on StoreError catch (e) {
            debugPrint(
              'SyncV2Service: rebuild skipping ${envelope.id} '
              '(${envelope.opType}): $e',
            );
          }
        }
      }
      if (await _cache.shouldReindexSearch()) {
        await _cache.reindexAll();
      }
      _notifyStoreChanged();
      return replayed;
    } catch (e) {
      // Fail loud with progress; the store stays cleared and the replay is
      // idempotent — the user re-runs.
      debugPrint(
        'SyncV2Service: local rebuild failed after $replayed replayed '
        'operation(s): $e',
      );
      rethrow;
    } finally {
      _rebuildInFlight = false;
    }
  }

  /// The full durable archive for [workspaceId]: every applied envelope
  /// (server + local). Replay order is the relay-materialization order:
  /// rows with an exact relay seq replay in `server_seq` order (the order
  /// live pull applied them — relay seq, not HLC, disambiguates same-HLC
  /// envelopes and cross-device clock skew); rows without one (local-authored
  /// and pre-v53 `legacy_unknown` remote rows) replay AFTER, in HLC order
  /// with the rowid tiebreak for a deterministic replay of same-HLC ops.
  Future<List<Map<String, dynamic>>> _operationsArchive(
    String workspaceId,
  ) async {
    final db = await _database.database;
    return db.rawQuery(
      'SELECT * FROM relay_operations WHERE workspace_id = ? '
      'ORDER BY (server_seq IS NULL) ASC, server_seq ASC, '
      'hlc_physical ASC, hlc_logical ASC, rowid ASC',
      [workspaceId],
    );
  }

  static OperationEnvelope _envelopeFromRow(Map<String, dynamic> row) =>
      OperationEnvelope(
        id: row['id'] as String,
        workspaceId: row['workspace_id'] as String,
        actorId: row['actor_id'] as String,
        // deviceId is provenance-only and not part of the archive columns.
        deviceId: '',
        hlc: Hlc(
          physical: row['hlc_physical'] as int,
          logical: row['hlc_logical'] as int,
        ),
        affectedNodeIds:
            (jsonDecode(row['affected_node_ids'] as String) as List<dynamic>)
                .cast<String>(),
        opType: row['op_type'] as String,
        payload: jsonDecode(row['payload'] as String) as Map<String, dynamic>,
        timestamp: row['timestamp'] as String,
      );

  // --- realtime acceleration path (WIRE.md) -----------------------------------

  /// Starts the realtime WebSocket acceleration path for the current
  /// workspace. [apiKey] authenticates the upgrade as
  /// `Authorization: Bearer <apiKey>` (the same per-server key the Dio layer
  /// attaches as `X-API-Key`); the URL itself carries no credential — the
  /// relay retired `?token=`.
  ///
  /// Every (re)connect sends a fresh `hello`: a restoreEpoch change or a
  /// `latestSeq` ahead of the cursor triggers a catch-up pull; `ops` frames
  /// buffer while a pull runs and drain through the same apply path as
  /// catch-up (op-id dedupe makes the overlap harmless). Live frames advance
  /// the cursor only across contiguous seqs; a gap or unsequenced frame
  /// triggers an HTTP catch-up pull rather than a cursor jump.
  void startRealtime({required String apiKey}) {
    if (serverless) return;
    final generation = ++_realtimeGeneration;
    final baseUrl = dio.options.baseUrl;
    getWorkspaceId().then((workspaceId) {
      // Stopped (or restarted) while the workspace lookup was in flight.
      if (generation != _realtimeGeneration) return;
      if (workspaceId == null || _ws != null) return;
      final client = RelayWsClient(
        url: buildRelayWsUrl(baseUrl, workspaceId),
        headers: {'Authorization': 'Bearer $apiKey'},
        connector: wsConnectorOverride,
        onHello: (hello) {
          _runWsWork(_onWsHello(hello, workspaceId));
        },
        onOps: (envelopes, seqs) {
          _onRemoteOps(envelopes, seqs);
        },
        onAck: (savedIds) {
          _runWsWork(_onWsAck(savedIds));
        },
        onPresence: _presence.add,
        onError: (error) {
          lastRealtimeError = error.toString();
          onRealtimeError?.call(lastRealtimeError!);
          debugPrint('SyncV2Service: realtime error: $error');
        },
      );
      _ws = client;
      client.start();
    });
  }

  /// Stops the realtime stream (clean close, no reconnect) and drops any
  /// buffered frames.
  Future<void> stopRealtime() async {
    // Invalidate any start whose workspace lookup is still in flight.
    _realtimeGeneration++;
    _wsBuffer.clear();
    final client = _ws;
    _ws = null;
    if (client != null) {
      await client.stop();
    }
    // Drain work queued by in-flight frames: a stop (logout, workspace
    // switch, teardown) must never leave callbacks running against state
    // that has been closed behind them.
    final pending = _pendingWsWork.toList(growable: false);
    if (pending.isNotEmpty) {
      await Future.wait(pending);
    }
  }

  /// Runs [work] kicked off by a WS frame, tracking it for
  /// [stopRealtime]'s drain. A rejection (e.g. the relay drops mid-catch-up
  /// on reconnect) routes to the realtime error surface instead of escaping
  /// as an unhandled future error.
  void _runWsWork(Future<void> work) {
    _pendingWsWork.add(work);
    unawaited(
      work
          .then<void>(
            (_) {},
            onError: (Object error) {
              lastRealtimeError = error.toString();
              onRealtimeError?.call(lastRealtimeError!);
              debugPrint('SyncV2Service: realtime work failed: $error');
            },
          )
          .whenComplete(() => _pendingWsWork.remove(work)),
    );
  }

  Future<void> _onWsHello(WsHelloInfo hello, String workspaceId) async {
    _lastObservedRestoreEpoch = hello.restoreEpoch;
    if (_lastObservedHeadSeq == null || hello.latestSeq > _lastObservedHeadSeq!) {
      _lastObservedHeadSeq = hello.latestSeq;
    }
    final localEpoch = await _watermarks.getRestoreEpoch(workspaceId);
    final cursor = await _watermarks.getCursorSeq(workspaceId);
    if (hello.restoreEpoch != localEpoch) {
      // The server restored/rebuilt: wipe + resync from 0 (the outbox is
      // parked and re-pushed after the catch-up), then the pull's finally
      // drains the frame buffer.
      await _resyncFromEpochChange(workspaceId, hello.restoreEpoch);
    } else if (hello.latestSeq > cursor) {
      // Behind: catch up over HTTP from the seq cursor.
      await pull();
    } else {
      await _drainWsBuffer();
    }
  }

  /// Server restoreEpoch changed (advertised by a WS hello): park unsent
  /// ops (the outbox survives), wipe the derived state, and resync from
  /// seq 0. Mirrors the TS engine's resyncFromEpochChange.
  Future<void> _resyncFromEpochChange(String workspaceId, int newEpoch) async {
    await _cache.clear();
    await _watermarks.resetWorkspace(workspaceId);
    await _watermarks.setReceived(
      workspaceId,
      const Hlc(physical: 0, logical: 0),
      restoreEpoch: newEpoch,
      cursorSeq: 0,
    );
    final pulled = await _pullGeneration(workspaceId, requeuePending: true);
    // Web parity: the resync pull is a normal pull, including the
    // best-effort snapshot auto-upload the wiped relay needs to re-cover.
    await _maybeAutoUploadSnapshot(pulled.meta);
  }

  void _onRemoteOps(
    List<Map<String, dynamic>> envelopes,
    Map<String, int> seqs,
  ) {
    if (envelopes.isEmpty) return;
    _wsBuffer.add((envelopes: envelopes, seqs: seqs));
    if (!_pullInFlight) {
      unawaited(_drainWsBuffer());
    }
  }

  Future<void> _drainWsBuffer() async {
    if (_pullInFlight || _wsDraining) return;
    _wsDraining = true;
    int? lastGapRetryCursor;
    try {
      while (_wsBuffer.isNotEmpty && !_pullInFlight) {
        final frames = _wsBuffer.toList(growable: false);
        _wsBuffer.clear();
        final byId = <String, ({WireEnvelope wire, int seq})>{};
        final unsequenced = <WireEnvelope>[];
        for (final frame in frames) {
          for (final raw in frame.envelopes) {
            final wire = WireEnvelope.fromJson(raw);
            final seq = frame.seqs[wire.id];
            if (seq == null) {
              unsequenced.add(wire);
              continue;
            }
            final prior = byId[wire.id];
            if (prior == null || seq < prior.seq) {
              byId[wire.id] = (wire: wire, seq: seq);
            }
          }
        }
        final sorted = byId.values.toList()
          ..sort((a, b) {
            final c = a.seq.compareTo(b.seq);
            return c != 0 ? c : a.wire.id.compareTo(b.wire.id);
          });
        final workspaceId = await getWorkspaceId();
        if (workspaceId == null) return;
        final cursorSeq = await _watermarks.getCursorSeq(workspaceId);
        final futureSeqs = sorted
            .map((item) => item.seq)
            .where((s) => s > cursorSeq)
            .toSet()
            .toList()
          ..sort();
        var expected = cursorSeq + 1;
        for (final s in futureSeqs) {
          if (s < expected) continue;
          if (s != expected) break;
          expected++;
        }
        final contiguousMax = expected - 1;
        final ready = sorted.where((item) => item.seq <= contiguousMax).toList();
        final deferred = sorted.where((item) => item.seq > contiguousMax).toList();
        final hasGap = deferred.isNotEmpty;

        try {
          if (ready.isNotEmpty) {
            final readyWires = [for (final item in ready) item.wire];
            final opened = await _decryptWireForApply(readyWires);
            for (final e in opened) {
              validateRemoteEnvelopePreflight(e);
            }
            final readySeqs = <String, int>{};
            for (final item in ready) {
              readySeqs[item.wire.id] = item.seq;
            }
            await _applyRemoteBatchDeterministic(
              opened,
              seqs: readySeqs,
              advanceCursor: true,
            );
          }
          if (unsequenced.isNotEmpty) {
            final opened = await _decryptWireForApply(unsequenced);
            for (final e in opened) {
              validateRemoteEnvelopePreflight(e);
            }
            final c = await _watermarks.getCursorSeq(workspaceId);
            final uSeqs = <String, int>{
              for (var i = 0; i < opened.length; i++) opened[i].id: c + 1 + i,
            };
            await _applyRemoteBatchDeterministic(
              opened,
              seqs: uSeqs,
              advanceCursor: false,
            );
          }
        } catch (err) {
          _wsBuffer.clear();
          lastRealtimeError = err.toString();
          onRealtimeError?.call(lastRealtimeError!);
          return;
        }

        if (!hasGap) {
          lastGapRetryCursor = null;
          continue;
        }

        // Re-buffer deferred gap frames while HTTP pull fills the gap: an
        // in-flight pull may have captured its page before they landed.
        // Retry at most once per unchanged cursor — never spin on unclosable gaps.
        _wsBuffer.insert(0, (
          envelopes: [for (final item in deferred) item.wire.toJson()],
          seqs: <String, int>{for (final item in deferred) item.wire.id: item.seq},
        ));
        if (lastGapRetryCursor != null && lastGapRetryCursor == cursorSeq) {
          _wsBuffer.clear();
          return;
        }
        lastGapRetryCursor = cursorSeq;

        final inFlight = _pullFlight;
        if (inFlight != null) {
          try {
            await inFlight;
          } catch (_) {}
        } else if (!_pullInFlight) {
          try {
            await pull();
          } catch (err) {
            lastRealtimeError = err.toString();
            onRealtimeError?.call(lastRealtimeError!);
          }
        }
      }
    } on FormatException catch (e) {
      _wsBuffer.clear();
      lastRealtimeError = e.toString();
      onRealtimeError?.call(lastRealtimeError!);
      debugPrint('SyncV2Service: dropping WS buffer after $e');
    } finally {
      _wsDraining = false;
      if (!_pullInFlight && _wsBuffer.isNotEmpty) {
        unawaited(_drainWsBuffer());
      }
    }
  }

  Future<void> _onWsAck(List<String> savedIds) async {
    // Server acks ids pushed over the socket (a no-op for HTTP-pushed ids).
    await _outbox.removeByEnvelopeIds(savedIds);
  }

  void _maybeScheduleVerifiedRebuild(
    LatestSnapshotResponse meta,
    int cursorSeq,
    int verifiedSeq,
  ) {
    final behind = cursorSeq - (meta.upToSeq ?? 0);
    if (behind > _snapshotSelfHealBehindOps && _rebuildAttempts < 2) {
      if (!meta.isServerLogComplete) {
        _reportPrunedRebuildSkipped(meta);
        return;
      }
      if (!_rebuildRequested) {
        _rebuildRequested = true;
        debugPrint(
          'SyncV2Service: server snapshot is $behind ops behind and this '
          'device restored from a snapshot (upload-gated) — scheduling a '
          'verified rebuild (local wipe + full log replay).',
        );
      }
      return;
    }
    if (!_snapshotUnverifiedReported) {
      _snapshotUnverifiedReported = true;
      debugPrint(
        'SyncV2Service: snapshot upload skipped: store content verified '
        'through seq $verifiedSeq but the cursor is at $cursorSeq (restored '
        'from a snapshot — upstream trust); upload resumes after a full '
        'local replay.',
      );
    }
  }

  PrunedRebuildSkippedException _prunedRebuildError(
    LatestSnapshotResponse meta,
  ) {
    final detail = meta.prunedEnvelopeCount != null
        ? '${meta.prunedEnvelopeCount} pruned envelope(s), oldest surviving '
              'seq ${meta.oldestSeq ?? 'none'}'
        : 'oldest surviving seq ${meta.oldestSeq ?? 'none'}';
    return PrunedRebuildSkippedException(
      'verified rebuild skipped: the server log is pruned ($detail), so '
      'replaying from seq 0 cannot rebuild pre-prune state. The local store '
      'and restored snapshot were left intact (snapshot + tail replay); a '
      'full-log rebuild requires an unpruned log.',
    );
  }

  void _reportPrunedRebuildSkipped(LatestSnapshotResponse meta) {
    if (_prunedRebuildReported) return;
    _prunedRebuildReported = true;
    final error = _prunedRebuildError(meta);
    final sink = onDiagnostic;
    if (sink != null) {
      sink(error);
    } else {
      debugPrint('SyncV2Service: ${error.message}');
    }
  }

  /// Manual verified rebuild (`rebuildFromServer` in `@notees/sync`).
  Future<void> rebuildFromServer() => runVerifiedRebuild(manual: true);

  /// Wipes the derived projection, replays the log from seq 0 with the
  /// snapshot ignored, and re-pushes any pending outbox envelopes. Fails
  /// closed BEFORE the wipe on a pruned relay log.
  Future<void> runVerifiedRebuild({bool manual = false}) async {
    _rebuildRequested = false;
    final workspaceId = await getWorkspaceId();
    if (workspaceId == null || serverless) return;
    final meta = await _relay.latestSnapshot(workspaceId);
    final localEpoch = await _watermarks.getRestoreEpoch(workspaceId);
    if (meta.restoreEpoch == localEpoch && !meta.isServerLogComplete) {
      if (await _watermarks.getRebuildPending(workspaceId)) {
        await _watermarks.setRebuildPending(workspaceId, false);
      }
      final error = _prunedRebuildError(meta);
      if (manual) throw error;
      _reportPrunedRebuildSkipped(meta);
      return;
    }
    _rebuildAttempts += 1;
    await _cache.clear();
    await _watermarks.resetWorkspace(workspaceId);
    await _watermarks.setReceived(
      workspaceId,
      const Hlc(physical: 0, logical: 0),
      restoreEpoch: localEpoch,
      cursorSeq: 0,
    );
    await _watermarks.setVerifiedSeq(workspaceId, 0);
    await _watermarks.setRebuildPending(workspaceId, true);
    try {
      final pulled = await _pullGeneration(
        workspaceId,
        requeuePending: true,
        ignoreSnapshot: true,
      );
      await _maybeAutoUploadSnapshot(pulled.meta);
    } finally {
      final cursor = await _watermarks.getCursorSeq(workspaceId);
      final verified = await _watermarks.getVerifiedSeq(workspaceId);
      if (verified >= cursor) {
        await _watermarks.setRebuildPending(workspaceId, false);
      }
    }
    if (await pendingOutboxCount() > 0) {
      await flush();
    }
    await _drainWsBuffer();
  }

  Future<int> _unacknowledgedOutboxRows() async {
    final db = await _database.database;
    final rows = await db.rawQuery('SELECT COUNT(*) AS n FROM relay_outbox');
    return rows.first['n'] as int;
  }

  /// Builds a derived-state snapshot from the local cache and uploads it
  /// to the relay (`PUT /snapshot/data`) when [snapshotUploadEnabled].
  /// Returns true only when an image was actually uploaded and the durable
  /// uploaded-snapshot watermark was advanced; returns false when uploads
  /// are disabled, serverless, no workspace is configured, or the pipeline
  /// skipped/failed (a skipped pipeline never advances the watermark).
  Future<bool> uploadSnapshot() async {
    if (!snapshotUploadEnabled) {
      _reportSnapshotUploadDisabledOnce();
      return false;
    }
    if (serverless) return false;
    final workspaceId = await getWorkspaceId();
    if (workspaceId == null) return false;
    if (await projectionHealth() != ProjectionHealth.fresh) return false;
    if (await _unacknowledgedOutboxRows() > 0) return false;
    final upToSeq = await _watermarks.getCursorSeq(workspaceId);
    final uploaded = await _uploadSnapshotPipeline(workspaceId, upToSeq);
    if (!uploaded) return false;
    await _watermarks.setUploadedSnapshotSeq(workspaceId, upToSeq);
    await _watermarks.setLastSnapshotUploadAt(workspaceId, _now());
    return true;
  }

  ({String workspaceId, int cursorSeq})? _pendingCheckpointTarget;
  Future<void>? _checkpointPipelineFlight;

  /// Runs heavy checkpoint build/seal/upload on a detached, coalesced flight
  /// so interactive `pull()` completion never waits for publication.
  void _scheduleCheckpointPipeline(String workspaceId, int cursorSeq) {
    _pendingCheckpointTarget = (workspaceId: workspaceId, cursorSeq: cursorSeq);
    if (_checkpointPipelineFlight != null) return;
    late final Future<void> flight;
    flight = Future<void>(() async {
      try {
        await syncYieldEventLoop();
        while (_pendingCheckpointTarget != null) {
          final target = _pendingCheckpointTarget!;
          _pendingCheckpointTarget = null;
          if (!snapshotUploadEnabled ||
              _restoreInProgress ||
              _rebuildRequested ||
              _database.isExplicitlyClosed) {
            continue;
          }
          await _runScheduledCheckpointUpload(target.workspaceId, target.cursorSeq);
        }
      } catch (e) {
        debugPrint('SyncV2Service: checkpoint publication skipped: $e');
      } finally {
        if (identical(_checkpointPipelineFlight, flight)) {
          _checkpointPipelineFlight = null;
        }
      }
    });
    _checkpointPipelineFlight = flight;
  }

  Future<void> _runScheduledCheckpointUpload(String workspaceId, int cursorSeq) async {
    try {
      final uploaded = await SyncMetrics.instance.measure(
        'checkpoint.upload_pipeline',
        () => _uploadSnapshotPipeline(workspaceId, cursorSeq),
      );
      if (!uploaded || _database.isExplicitlyClosed) return;
      await _watermarks.setUploadedSnapshotSeq(workspaceId, cursorSeq);
      await _watermarks.setLastSnapshotUploadAt(workspaceId, _now());
      // sync-engine.ts parity: the warn-once flags reset on success.
      _snapshotOversizeReported = false;
      _snapshotQuarantineReported = false;
      _snapshotUnverifiedReported = false;
    } on DioException catch (e) {
      if (e.response?.statusCode == 413) {
        if (!_snapshotOversizeReported) {
          _snapshotOversizeReported = true;
          debugPrint(
            'SyncV2Service: snapshot upload rejected: the local projection '
            'exceeds the relay\'s size cap (413). A server-side snapshot '
            'covers restore; the client upload stays skipped this session.',
          );
        }
      } else {
        debugPrint('SyncV2Service: snapshot auto-upload failed: $e');
      }
    } catch (e) {
      // Best-effort: a failed upload must not fail sync.
      debugPrint('SyncV2Service: snapshot auto-upload failed: $e');
    }
  }

  /// Awaits any in-flight or queued best-effort checkpoint publication.
  Future<void> settleCheckpointUploads() async {
    while (_checkpointPipelineFlight != null) {
      await _checkpointPipelineFlight;
    }
  }

  bool _snapshotUploadDisabledReported = false;

  void _reportSnapshotUploadDisabledOnce() {
    if (_snapshotUploadDisabledReported) return;
    _snapshotUploadDisabledReported = true;
    debugPrint(
      'SyncV2Service: checkpoint uploads are disabled '
      '(snapshotUploadEnabled=false); outbox push and catch-up pull are unaffected.',
    );
  }

  /// Best-effort snapshot upload at the end of a successful pull, the
  /// `maybeUploadSnapshot` port (sync-engine.ts): upload only when the local
  /// seq cursor is ahead of BOTH the server checkpoint and this device's
  /// durable uploaded-snapshot watermark.
  Future<void> _maybeAutoUploadSnapshot(
    LatestSnapshotResponse meta,
  ) async {
    if (!snapshotUploadEnabled) {
      _reportSnapshotUploadDisabledOnce();
      return;
    }
    if (serverless || _database.isExplicitlyClosed) return;
    final workspaceId = await getWorkspaceId();
    if (workspaceId == null) return;
    final health = await projectionHealth();
    if (health != ProjectionHealth.fresh) {
      if (!_snapshotQuarantineReported) {
        _snapshotQuarantineReported = true;
        debugPrint(
          'SyncV2Service: snapshot upload skipped: projection health is '
          '${health.name} (requires fresh) — checkpoints publish only from a '
          'clean projection at head.',
        );
      }
      return;
    }
    if (await _unacknowledgedOutboxRows() > 0) {
      debugPrint(
        'SyncV2Service: snapshot upload skipped: local outbox carries unacknowledged write(s) — checkpoints must reflect only the relay log.',
      );
      return;
    }
    final cursorSeq = await _watermarks.getCursorSeq(workspaceId);
    // Content-verification invariant (`@notees/sync` verifiedSeq parity): a
    // device whose store came from a snapshot restore (verifiedSeq < cursor)
    // holds upstream-trust bytes and must not re-upload them over the relay.
    final verifiedSeq = await _watermarks.getVerifiedSeq(workspaceId);
    if (verifiedSeq < cursorSeq) {
      _maybeScheduleVerifiedRebuild(meta, cursorSeq, verifiedSeq);
      return;
    }
    final newerThanServer =
        // sync-engine.ts parity: a non-canonical checkpoint never counts as
        // covering the head — a fresh canonical image at the SAME watermark
        // strictly supersedes it (a pre-canonical checkpoint parked at the
        // head would otherwise block its own replacement forever).
        !meta.hasSnapshot ||
            meta.storeSchemaVersion == null ||
            meta.storeSchemaVersion != canonicalSnapshotFormatVersion ||
            cursorSeq > (meta.upToSeq ?? 0);
    final uploaded = await _watermarks.getUploadedSnapshotSeq(workspaceId);
    final newerThanUploaded = uploaded == null || cursorSeq > uploaded;
    if (!newerThanServer || !newerThanUploaded) return;
    final lastUploadAt = await _watermarks.getLastSnapshotUploadAt(workspaceId);
    if (_snapshotUploadMinIntervalMs > 0 &&
        lastUploadAt != null &&
        meta.hasSnapshot &&
        _now() - lastUploadAt < _snapshotUploadMinIntervalMs) {
      final upTo = meta.upToSeq;
      final behind = upTo == null ? (1 << 62) : cursorSeq - upTo;
      if (behind < _snapshotUploadBehindOps) return;
    }
    if (!await _autoUploadGate()) return;
    _scheduleCheckpointPipeline(workspaceId, cursorSeq);
  }

  /// The file-based upload pipeline shared by the explicit trigger and the
  /// auto-upload: build the image in a temp file → compact at the web
  /// threshold → seal (keyed) → size-rule the transport (single PUT streamed
  /// from disk ≤48 MiB, 64 MiB multipart parts above; ≥256 MiB sealed skips
  /// with a warn-once) → temp cleanup in a `finally`. Peak RAM ≈ 2× part
  /// size, not ~3× the image. Returns whether an upload actually happened
  /// (a size-rule skip returns false so the caller does not advance the
  /// watermark).
  Future<bool> _uploadSnapshotPipeline(String workspaceId, int upToSeq) =>
      _snapshotPipelineMutex.run(() => _uploadSnapshotPipelineLocked(workspaceId, upToSeq));

  Future<bool> _uploadSnapshotPipelineLocked(String workspaceId, int upToSeq) async {
    final tempDir = await getTemporaryDirectory();
    final stamp = _nextTempStamp();
    final sealedPath = join(
      tempDir.path,
      'notees_snapshot_upload_$stamp.sealed',
    );
    try {
      final buildPath = await SyncMetrics.instance.measure(
        'checkpoint.build',
        () => _cache.buildV2SnapshotFile(workspaceId),
      );
      if (buildPath == null) return false;
      try {
        // buildV2SnapshotFile already wrote a VACUUMed canonical image on a
        // scratch DB. The upload always seals — E2EE is the only mode; a null
        // key here is the unreachable locked state and fails loud.
        if (_workspaceKey == null) {
          throw StateError(
            'snapshot upload without a workspace key (E2EE is the only mode)',
          );
        }
        await SyncMetrics.instance.measure(
          'checkpoint.seal',
          () => encryptBytesToFile(_workspaceKey!, buildPath, sealedPath),
        );
        final wirePath = sealedPath;
        final wireSize = await File(wirePath).length();
        // sync-engine.ts parity: SNAPSHOT_UPLOAD_BODY_LIMIT — the pre-flight
        // guard mirroring the relay's route-local body cap: skip rather than
        // transfer a body the relay would reject with 413.
        if (wireSize >= _snapshotUploadLimit) {
          if (!_snapshotOversizeReported) {
            _snapshotOversizeReported = true;
            debugPrint(
              'SyncV2Service: snapshot upload skipped: the sealed local '
              'projection (${wireSize ~/ 1048576} MiB) meets the relay\'s '
              'body cap — uploading would be rejected. A server-side '
              'snapshot covers restore; the client upload stays skipped '
              'this session.',
            );
          }
          return false;
        }
        // sync-engine.ts parity: SNAPSHOT_CHUNK_THRESHOLD — sealed ≤48 MiB
        // rides a single PUT (streamed from disk); above, 64 MiB parts.
        if (wireSize > _snapshotChunkThreshold) {
          final uploadId = Uuid7.generate();
          final partCount =
              (wireSize + _snapshotPartSize - 1) ~/ _snapshotPartSize;
          final raf = await File(wirePath).open();
          try {
            for (var index = 0; index < partCount; index++) {
              final part = await raf.read(_snapshotPartSize);
              await _relay.uploadSnapshotPart(
                workspaceId: workspaceId,
                uploadId: uploadId,
                index: index,
                bytes: part,
              );
            }
          } finally {
            await raf.close();
          }
          await _relay.commitSnapshot(
            workspaceId: workspaceId,
            uploadId: uploadId,
            parts: partCount,
            upToSeq: upToSeq,
            keyEpoch: _activeKeyEpoch,
            storeSchemaVersion: canonicalSnapshotFormatVersion,
          );
          return true;
        }
        await _relay.uploadSnapshotFile(
          workspaceId: workspaceId,
          path: wirePath,
          upToSeq: upToSeq,
          keyEpoch: _activeKeyEpoch,
          storeSchemaVersion: canonicalSnapshotFormatVersion,
        );
        return true;
      } finally {
        for (final path in [buildPath, sealedPath]) {
          try {
            final file = File(path);
            if (await file.exists()) await file.delete();
          } catch (_) {
            // Best-effort cleanup.
          }
        }
      }
    } finally {
      // The build file is cleaned by the inner finally; this guards the
      // sealed file when the pipeline dies before entering it.
      try {
        final file = File(sealedPath);
        if (await file.exists()) await file.delete();
      } catch (_) {
        // Best-effort cleanup.
      }
    }
  }

  /// Remote terminal dispositions (`quarantined_envelope`) — strictly separate
  /// from local outbox quarantine (`relay_outbox` state `quarantined`).
  Future<int> remoteQuarantinedCount() => _remoteApplier.remoteQuarantinedCount();

  /// Parked unresolved remote dependencies (`pending_dependency`).
  Future<int> remoteDeferredCount() => _remoteApplier.pendingDependencyCount();

  Future<List<String>> remotePendingDependencyIds() =>
      _remoteApplier.pendingDependencyIds();

  Future<List<Map<String, Object?>>> remoteDispositionRows() =>
      _remoteApplier.quarantinedRows();

  Future<int> currentCursorSeq() async {
    final ws = await getWorkspaceId();
    return ws == null ? 0 : _watermarks.getCursorSeq(ws);
  }

  Future<int> verifiedSeqValue() async {
    final ws = await getWorkspaceId();
    return ws == null ? 0 : _watermarks.getVerifiedSeq(ws);
  }

  /// Remote materialization health of the local projection against [targetSeq]
  /// (or the last observed relay head) — exact TS `SyncEngine.getProjectionHealth`
  /// derivation over remote materialization state only.
  Future<ProjectionHealth> projectionHealth({int? targetSeq}) async {
    try {
      if (_database.isExplicitlyClosed) {
        return ProjectionHealth.unavailable;
      }
      if (_restoreInProgress) return ProjectionHealth.restoring;
      final workspaceId = await getWorkspaceId();
      if (workspaceId == null) return ProjectionHealth.behind;
      if (await _watermarks.getRebuildPending(workspaceId)) {
        return ProjectionHealth.restoring;
      }
      if (_lastObservedRestoreEpoch == null) {
        return ProjectionHealth.behind;
      }
      final localEpoch = await _watermarks.getRestoreEpoch(workspaceId);
      if (_lastObservedRestoreEpoch != localEpoch) {
        return ProjectionHealth.behind;
      }
      if (await _remoteApplier.pendingDependencyCount() > 0) {
        return ProjectionHealth.behind;
      }
      final cursorSeq = await _watermarks.getCursorSeq(workspaceId);
      final target = targetSeq ?? _lastObservedHeadSeq;
      if (target == null || cursorSeq < target) return ProjectionHealth.behind;
      if (await _remoteApplier.remoteQuarantinedCount() > 0) {
        return ProjectionHealth.quarantined;
      }
      return ProjectionHealth.fresh;
    } catch (_) {
      return ProjectionHealth.unavailable;
    }
  }

  static bool _allowAutoUpload() => true;

  /// Warn-once flags (sync-engine.ts parity: `snapshotOversizeReported` /
  /// `snapshotQuarantineReported`).
  bool _snapshotOversizeReported = false;
  bool _snapshotQuarantineReported = false;

  /// Sealed-image single-PUT ceiling; above it the upload rides the
  /// part+commit multipart flow (WIRE.md; `SNAPSHOT_CHUNK_THRESHOLD` in the
  /// TS engine, 48 MiB). Injectable for tests.
  final int _snapshotChunkThreshold;

  /// Part size for the multipart flow (the relay's per-part contract is
  /// ≤64 MiB; `SNAPSHOT_PART_SIZE` in the TS engine). Injectable for tests.
  final int _snapshotPartSize;

  /// Pre-flight sealed-image ceiling mirroring the relay's route-local body
  /// cap (`SNAPSHOT_UPLOAD_BODY_LIMIT` in the TS engine, 256 MiB): at or
  /// above it the upload skips with a warn-once report. Injectable for
  /// tests.
  final int _snapshotUploadLimit;

  /// The network gate for the AUTO upload (sync-engine.ts has no such gate;
  /// this is the plan's mobile extension): the Settings "Wi-Fi only" switch
  /// composed with the unmetered heuristic, wired by the app layer. The
  /// explicit Settings trigger bypasses it.
  final FutureOr<bool> Function() _autoUploadGate;

  /// Serverless flush: applies pending envelopes to the local derived cache
  /// without pushing them anywhere.
  ///
  /// Envelopes already recorded as locally applied (`is_local = 1`) are
  /// skipped, so repeated flushes are cheap no-ops. The rows stay in the
  /// outbox (state `pending`) so a later server attach pushes them through
  /// the normal path.
  Future<void> _flushServerless(List<PendingRelayEnvelope> pending) async {
    final known = await _localOperationIds(
      pending.map((p) => p.envelope.id).toList(),
    );
    final fresh = pending.where((p) => !known.contains(p.envelope.id)).toList();
    if (fresh.isEmpty) return;

    final appliers = RelayAppliers(_cache);
    final envelopes = <OperationEnvelope>[];
    for (final entry in fresh) {
      await appliers.apply(entry.envelope);
      envelopes.add(entry.envelope);
    }
    await _recordOperations(envelopes, isLocal: true);

    if (await _cache.shouldReindexSearch()) {
      await _cache.reindexAll();
    }
    _notifyStoreChanged();
  }

  /// Ids from [ids] already recorded as applied locally (serverless mode).
  Future<Set<String>> _localOperationIds(List<String> ids) async {
    if (ids.isEmpty) return const {};
    final db = await _database.database;
    final placeholders = ids.map((_) => '?').join(',');
    final rows = await db.rawQuery(
      'SELECT id FROM relay_operations WHERE is_local = 1 AND id IN ($placeholders)',
      ids,
    );
    return rows.map((r) => r['id'] as String).toSet();
  }

  Future<List<String>> _authorAffectedNodeIds(
    String opType,
    Map<String, dynamic> payload,
    List<String> affectedNodeIds,
  ) async {
    if (opType == 'object.delete') {
      final ids = await _cache.subtreeUuidsFor([payload['objectId'] as String]);
      if (ids.length > 10000) {
        throw const SyncV2Exception(
          'Cannot delete a subtree with more than 10,000 nodes in one operation.',
        );
      }
      return ids;
    }
    if (opType == 'trash.empty') {
      final roots = await _cache.nonPermanentTrashRootIds();
      final ids = await _cache.subtreeUuidsFor(roots);
      if (ids.length > 10000) {
        throw const SyncV2Exception(
          'Cannot empty a trash with more than 10,000 nodes in one operation.',
        );
      }
      return ids;
    }
    return affectedNodeIds;
  }

  /// Builds a relay envelope for a raw [opType]/[payload]: fresh id, the
  /// advanced local HLC, the current workspace. Shared by [emitLocal] and
  /// the default-mirror sweep.
  Future<OperationEnvelope> _buildEnvelope({
    required String opType,
    required Map<String, dynamic> payload,
    required List<String> affectedNodeIds,
    String client = 'flutter',
  }) async {
    final workspaceId = await getWorkspaceId();
    if (workspaceId == null) {
      throw const SyncV2Exception('No workspace configured');
    }
    return OperationEnvelope(
      id: Uuid7.generate(),
      workspaceId: workspaceId,
      actorId: actorId,
      deviceId: _clientId,
      client: client,
      hlc: _clock.advance(),
      affectedNodeIds: await _authorAffectedNodeIds(
        opType,
        payload,
        affectedNodeIds,
      ),
      opType: opType,
      payload: payload,
      timestamp: DateTime.now().toUtc().toIso8601String(),
    );
  }

  Future<T> withoutUndoCapture<T>(Future<T> Function() body) async {
    final previous = _captureUndo;
    _captureUndo = false;
    try {
      return await body();
    } finally {
      _captureUndo = previous;
    }
  }

  Future<UndoEntry?> _captureUndoEntry(OperationEnvelope envelope) {
    return _captureUndo ? invertEnvelope(envelope, _cache) : Future.value(null);
  }

  Future<void> _applyUndoSpecs(List<UndoOpSpec> specs) async {
    for (final spec in specs) {
      var payload = spec.payload;
      if (spec.opType == 'object.update' && payload['contentAst'] is List) {
        final nextAst = (payload['contentAst'] as List)
            .map((token) => (token as Map).cast<String, dynamic>())
            .toList();
        payload = {
          ...payload,
          'textSplice': await _cache.buildTextSplice(
            payload['objectId'] as String,
            nextAst,
          ),
        };
      }
      final envelope = await _buildEnvelope(
        opType: spec.opType,
        payload: payload,
        affectedNodeIds: spec.affectedNodeIds,
      );
      await _outbox.enqueue(envelope);
      await _applyAndRecordLocal([envelope]);
    }
    await flush();
  }

  /// Builds a relay envelope for a raw [opType]/[payload], enqueues it in the
  /// outbox, applies it to the local cache and records it as locally applied.
  ///
  /// Used by the local workspace seed, which needs op types [enqueue] does
  /// not model plus immediate cache application. A later serverless [flush]
  /// skips the envelope via operation-id dedupe; after a server attach, flush
  /// pushes the still-pending outbox row.
  Future<OperationEnvelope> emitLocal({
    required String opType,
    required Map<String, dynamic> payload,
    required List<String> affectedNodeIds,
  }) async {
    if (opType == 'object.update' &&
        payload['contentAst'] is List &&
        payload['textSplice'] == null) {
      final nextAst = (payload['contentAst'] as List)
          .map((e) => (e as Map).cast<String, dynamic>())
          .toList();
      final splice = await _cache.buildTextSplice(
        payload['objectId'] as String,
        nextAst,
      );
      if (splice != null) payload = {...payload, 'textSplice': splice};
    }
    final envelope = await _buildEnvelope(
      opType: opType,
      payload: payload,
      affectedNodeIds: affectedNodeIds,
    );
    final undoEntry = await _captureUndoEntry(envelope);
    await _outbox.enqueue(envelope);
    await RelayAppliers(_cache).apply(envelope);
    await _recordOperations([envelope], isLocal: true);
    if (undoEntry != null) undoJournal.record(undoEntry);
    _notifyStoreChanged();
    return envelope;
  }

  /// Authors the sealed `asset.attach` op after a CAS upload (the zero-knowledge
  /// server stores CAS bytes + metadata only and never writes workspace envelopes).
  Future<OperationEnvelope> attachUploadedAsset({
    required String objectId,
    required String assetId,
    required String hash,
    required String mimeType,
    required int size,
    required String originalName,
  }) => emitLocal(
    opType: 'asset.attach',
    payload: OperationPayloads.assetAttach(
      objectId: objectId,
      assetId: assetId,
      hash: hash,
      mimeType: mimeType,
      size: size,
      originalName: originalName,
    ),
    affectedNodeIds: [objectId, assetId],
  );

  /// User-defined class ORDER (class.reorder, display-only LWW-by-arrival):
  /// writes the node's full ordered member list; the applier keeps ordered
  /// members first and appends any unlisted present members sorted by id
  /// (`WorkspaceClient.reorderClasses` parity). Applied locally, push kicked
  /// off on the next flush.
  Future<OperationEnvelope> reorderClasses({
    required String objectId,
    required List<String> classIds,
  }) => emitLocal(
    opType: 'class.reorder',
    payload: OperationPayloads.classReorder(
      objectId: objectId,
      classIds: classIds,
    ),
    affectedNodeIds: [objectId],
  );

  /// Bullet-button writes: sets a property value at [idx] (0 = the
  /// single-value slot). Applied locally, push kicked off on the next flush
  /// (`enqueue`'s set_property intent only addresses idx 0 and cannot carry
  /// the multi_select array shape; these ride emitLocal like reorderClasses).
  Future<OperationEnvelope> setPropertyValue({
    required String objectId,
    required String propertySchemaId,
    required dynamic value,
    int idx = 0,
    String? elementId,
    Map<String, dynamic>? metadata,
  }) => emitLocal(
    opType: 'property.set',
    payload: OperationPayloads.propertySet(
      objectId: objectId,
      propertySchemaId: propertySchemaId,
      value: value,
      idx: idx,
      elementId: elementId,
      metadata: metadata,
    ),
    affectedNodeIds: [objectId],
  );

  /// Bullet-button writes: clears the property slot at [idx] (the
  /// "None" row of the value-display sheet).
  Future<OperationEnvelope> unsetPropertyValue({
    required String objectId,
    required String propertySchemaId,
    String? elementId,
    int idx = 0,
  }) => emitLocal(
    opType: 'property.unset',
    payload: OperationPayloads.propertyUnset(
      objectId: objectId,
      propertySchemaId: propertySchemaId,
      elementId: elementId,
      idx: idx,
    ),
    affectedNodeIds: [objectId],
  );

  /// The node-alias write (SCHEMA.md "Node aliases"): point [objectId]'s
  /// `aliasedNodeId` at [aliasedNodeId] — the main page the alias names —
  /// or clear the field with an explicit `null` (presence writes,
  /// present-null clears, the wire node fields precedent). The applier
  /// cycle-checks a non-null target and fails loud, never applying a
  /// cyclic alias. Applied locally, push kicked off on the next flush
  /// (rides emitLocal like reorderClasses).
  Future<OperationEnvelope> setAliasedNode({
    required String objectId,
    required String? aliasedNodeId,
  }) => emitLocal(
    opType: 'object.update',
    payload: OperationPayloads.objectUpdate(
      objectId: objectId,
      aliasedNodeId: aliasedNodeId,
    ),
    affectedNodeIds: [objectId],
  );

  /// Rewrites the workspace (and optionally actor) id of all locally produced
  /// relay state: pending outbox envelopes, recorded operations and
  /// favorites. Called when a local profile attaches a server, so the
  /// accumulated outbox maps onto the server workspace and its actor.
  Future<void> remapWorkspace(
    String fromWorkspaceId,
    String toWorkspaceId, {
    String? actorId,
  }) async {
    final db = await _database.database;

    // Outbox rows embed the workspace/actor ids inside the envelope JSON;
    // rewrite row by row instead of relying on SQLite JSON1 availability.
    final rows = await db.query(
      'relay_outbox',
      columns: ['id', 'envelope_json', 'state', 'last_error', 'error_class'],
    );
    for (final row in rows) {
      final envelopeJson =
          jsonDecode(row['envelope_json'] as String) as Map<String, dynamic>;
      if (envelopeJson['workspaceId'] != fromWorkspaceId) continue;
      envelopeJson['workspaceId'] = toWorkspaceId;
      if (actorId != null) envelopeJson['actorId'] = actorId;
      final state = row['state'] as String?;
      final errorClass = row['error_class'] as String?;
      final lastError = row['last_error'] as String?;
      // Preserve deterministic 4xx quarantines; reset transient/auth/custody
      // failures (and legacy ambiguous quarantines) back to pending for retry.
      final isDeterministic4xxQuarantine = state == 'quarantined' &&
          (errorClass == OutboxErrorClasses.validation ||
              (errorClass == null &&
                  (lastError?.startsWith('validation_failed') == true ||
                      lastError?.startsWith('not_found') == true)));
      final updated = <String, Object?>{
        'envelope_json': jsonEncode(envelopeJson),
      };
      if (isDeterministic4xxQuarantine) {
        updated['error_class'] = OutboxErrorClasses.validation;
      } else {
        updated['state'] = 'pending';
        updated['attempt_count'] = 0;
        updated['next_retry_at'] = null;
        updated['error_class'] = null;
      }
      await db.update(
        'relay_outbox',
        updated,
        where: 'id = ?',
        whereArgs: [row['id']],
      );
    }

    final operationValues = <String, dynamic>{'workspace_id': toWorkspaceId};
    if (actorId != null) operationValues['actor_id'] = actorId;
    await db.update(
      'relay_operations',
      operationValues,
      where: 'workspace_id = ?',
      whereArgs: [fromWorkspaceId],
    );

    final favoriteValues = <String, dynamic>{'workspace_id': toWorkspaceId};
    if (actorId != null) favoriteValues['actor_id'] = actorId;
    await db.update(
      'user_favorite',
      favoriteValues,
      where: 'workspace_id = ?',
      whereArgs: [fromWorkspaceId],
    );
  }

  /// Maps a local [OperationIntent] to a relay envelope (WIRE.md +
  /// `op-types.ts`). Legacy intents with no relay op (restore, favorites,
  /// task completions) throw [UnsupportedError] — fail loud rather than
  /// silently dropping or emitting an op the relay would 422.
  Future<OperationEnvelope> _intentToEnvelope(
    OperationIntent op,
    String workspaceId,
  ) async {
    final id = Uuid7.generate();
    final hlc = _clock.advance();
    final affectedNodeIds = op.type == 'reorder_favorites'
        ? (op.favoriteNodeUuids ?? const <String>[])
        : [op.nodeUuid, if (op.parentUuid != null) op.parentUuid!];
    final timestamp = DateTime.now().toUtc().toIso8601String();

    late final String opType;
    late final Map<String, dynamic> payload;

    switch (op.type) {
      case 'create':
        final classIds = List<String>.from(op.classUuids ?? []);
        if (op.isTask && !classIds.contains(SystemClassUuids.task)) {
          classIds.add(SystemClassUuids.task);
        }
        if (op.isDaily && !classIds.contains(SystemClassUuids.day)) {
          classIds.add(SystemClassUuids.day);
        }
        if (op.isMonthly && !classIds.contains(SystemClassUuids.month)) {
          classIds.add(SystemClassUuids.month);
        }
        if (op.isYearly && !classIds.contains(SystemClassUuids.year)) {
          classIds.add(SystemClassUuids.year);
        }
        // Embedding flag (Revision 12): root and journal creates are
        // standalone (document chrome — the Page role; isEmbedded = false);
        // a parented non-journal node embeds in the parent's body (the
        // Block role, the applier default; the intent states it explicitly
        // so the payload is self-describing).
        final isEmbedded =
            !(op.isPage ||
                op.isDaily ||
                op.isMonthly ||
                op.isYearly ||
                op.parentUuid == null);
        // Title-is-content: `name` is only the initial text content when no
        // explicit contentAst is given (the builder wraps it in a single
        // text token; the editor path pre-parses markdown-ish markers here).
        final contentAst =
            op.contentAst ??
            (op.name != null ? AstBuilder.parseInline(op.name!) : null);
        opType = 'object.create';
        payload = OperationPayloads.objectCreate(
          objectId: op.nodeUuid,
          isEmbedded: isEmbedded,
          classIds: classIds,
          tagIds: op.tagUuids,
          contentAst: contentAst,
          parentId: op.parentUuid,
          afterId: op.afterUuid,
          beforeId: op.beforeUuid,
        );
      case 'update_content':
        opType = 'object.update';
        payload = OperationPayloads.objectUpdate(
          objectId: op.nodeUuid,
          contentAst: op.contentAst,
          textSplice: await _cache.buildTextSplice(op.nodeUuid, op.contentAst!),
        );
      case 'update_node':
        // Title-is-content: the protocol has no object `name` field, so a
        // rename is a contentAst replacement (the title IS the content).
        opType = 'object.update';
        final renamedAst = AstBuilder.parseInline(op.name!);
        payload = OperationPayloads.objectUpdate(
          objectId: op.nodeUuid,
          contentAst: renamedAst,
          textSplice: await _cache.buildTextSplice(op.nodeUuid, renamedAst),
        );
      case 'update_icon':
        opType = 'object.update';
        payload = OperationPayloads.objectUpdate(
          objectId: op.nodeUuid,
          icon: op.propertyValue as String?,
        );
      case 'update_color':
        // Tri-state color: "absent" never reaches this case (the caller
        // omits the color argument and no op is enqueued); a queued op with
        // a null propertyValue is an EXPLICIT CLEAR — the payload builder
        // turns it into `"color": null`, and the outbox envelope JSON keeps
        // the key through an offline round-trip.
        opType = 'object.update';
        payload = OperationPayloads.objectUpdate(
          objectId: op.nodeUuid,
          color: op.propertyValue as String?,
        );
      case 'delete':
        // Legacy node.delete was a hard delete; the relay carries that as
        // object.delete with permanent: true.
        opType = 'object.delete';
        payload = OperationPayloads.objectDelete(
          objectId: op.nodeUuid,
          permanent: true,
        );
      case 'archive':
        // The wire has no archive op; the soft tombstone (permanent: false) is the
        // recoverable-delete equivalent of the legacy node.archive (trash).
        opType = 'object.delete';
        payload = OperationPayloads.objectDelete(
          objectId: op.nodeUuid,
          permanent: false,
        );
      case 'restore':
        throw UnsupportedError(
          'restore has no op (Phase A gap): the op registry has no '
          'un-delete; object.delete is one-way',
        );
      case 'move':
        opType = 'object.move';
        payload = OperationPayloads.objectMove(
          objectId: op.nodeUuid,
          parentId: op.parentUuid,
          afterId: op.afterUuid,
          beforeId: op.beforeUuid,
        );
      case 'set_property':
        opType = 'property.set';
        payload = OperationPayloads.propertySet(
          objectId: op.nodeUuid,
          propertySchemaId: op.propertyUuid ?? '',
          value: op.propertyValue,
        );
      case 'add_class':
        // The registry has no class.assign op: class membership is an add-wins OR-Set
        // seeded by re-issuing object.create with the classIds to add (the
        // server keeps the tree untouched on a re-create).
        opType = 'object.create';
        payload = OperationPayloads.objectCreate(
          objectId: op.nodeUuid,
          classIds: [op.classUuid ?? ''],
        );
      case 'remove_class':
        // Class membership removal (class.unassign): the OR-Set remove
        // complement of the re-issued object.create add carrier.
        opType = 'class.unassign';
        payload = OperationPayloads.classUnassign(
          objectId: op.nodeUuid,
          classId: op.classUuid ?? '',
        );
      case 'add_tag':
        // The registry has no tag.assign op: tag membership is an add-wins OR-Set
        // seeded by re-issuing object.create with the tagIds to add (the
        // server keeps the tree untouched on a re-create).
        opType = 'object.create';
        payload = OperationPayloads.objectCreate(
          objectId: op.nodeUuid,
          tagIds: [op.tagUuid ?? ''],
        );
      case 'remove_tag':
        // Tag removal (lockstep): the OR-Set remove complement
        // of the re-issued object.create add carrier.
        opType = 'tag.unassign';
        payload = OperationPayloads.tagUnassign(
          objectId: op.nodeUuid,
          tagId: op.tagUuid ?? '',
        );
      case 'add_favorite':
      case 'remove_favorite':
      case 'reorder_favorites':
        throw UnsupportedError(
          '${op.type} has no op (Phase A gap): favorites were dropped '
          'from the op registry',
        );
      case 'task_record_completion':
      case 'task_delete_completion':
        throw UnsupportedError(
          '${op.type} has no op (Phase A gap): task completions were '
          'dropped from the op registry',
        );
      default:
        throw SyncV2Exception('Unsupported operation type: ${op.type}');
    }

    return OperationEnvelope(
      id: id,
      workspaceId: workspaceId,
      actorId: actorId,
      deviceId: _clientId,
      client: 'flutter',
      hlc: hlc,
      affectedNodeIds: await _authorAffectedNodeIds(
        opType,
        payload,
        affectedNodeIds,
      ),
      opType: opType,
      payload: payload,
      timestamp: timestamp,
    );
  }

  Future<void> _recordOperations(
    List<OperationEnvelope> envelopes, {
    required bool isLocal,
    int? serverSeq,
    String? seqSource,
  }) async {
    if (envelopes.isEmpty) return;
    final db = await _database.executor;
    final batch = db.batch();
    for (final envelope in envelopes) {
      batch.insert('relay_operations', {
        'id': envelope.id,
        'workspace_id': envelope.workspaceId,
        'actor_id': envelope.actorId,
        'hlc_physical': envelope.hlc.physical,
        'hlc_logical': envelope.hlc.logical,
        'affected_node_ids': jsonEncode(envelope.affectedNodeIds),
        'op_type': envelope.opType,
        'payload': jsonEncode(envelope.payload),
        'timestamp': envelope.timestamp,
        'is_local': isLocal ? 1 : 0,
        'server_seq': serverSeq,
        'seq_source': seqSource ?? (isLocal ? 'local' : 'legacy_unknown'),
      }, conflictAlgorithm: ConflictAlgorithm.replace);
    }
    await batch.commit(noResult: true);
  }

  Future<void> _updatePushWatermark(List<OperationEnvelope> envelopes) async {
    if (envelopes.isEmpty) return;
    final workspaceId = envelopes.first.workspaceId;
    var maxHlc = envelopes.first.hlc;
    for (final envelope in envelopes) {
      if (envelope.hlc.compareTo(maxHlc) > 0) {
        maxHlc = envelope.hlc;
      }
    }
    final current = await _watermarks.getPushed(workspaceId);
    if (current == null || maxHlc.compareTo(current) > 0) {
      await _watermarks.setPushed(workspaceId, maxHlc);
    }
  }

}

/// Apply outcome of a server envelope batch.
typedef _ApplyStats = ({int applied, Hlc maxHlc});

/// One buffered realtime `ops` frame.
typedef _WsOpsFrame = ({
  List<Map<String, dynamic>> envelopes,
  Map<String, int> seqs,
});


/// Outbox push outcome report — local outbox quarantine (`quarantinedIds`)
/// is strictly separate from remote materialization quarantine.
class OutboxFlushReport {
  const OutboxFlushReport({
    required this.errors,
    required this.acknowledgedIds,
    required this.pendingIds,
    required this.quarantinedIds,
    required this.attemptedCount,
  });

  final List<String> errors;
  final List<String> acknowledgedIds;
  final List<String> pendingIds;
  final List<String> quarantinedIds;
  final int attemptedCount;

  bool get success => errors.isEmpty && pendingIds.isEmpty && quarantinedIds.isEmpty;
}

/// Independent pull/push outcomes of one [SyncV2Service.syncCycle] run.
typedef SyncV2CycleResult = ({
  bool pullSuccess,
  String? pullError,
  OutboxFlushReport push,
  int? cursorSeq,
});
