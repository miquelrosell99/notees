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
import '../../data/repositories/node_cache_repository.dart';
import '../../data/repositories/relay_client.dart';
import '../../data/repositories/relay_outbox_repository.dart';
import '../../data/repositories/relay_ws_client.dart';
import '../../data/repositories/sync_watermark_repository.dart';
import '../models/node_history_entry.dart';
import '../models/relay/hlc.dart';
import '../models/relay/operation_envelope.dart';
import '../models/relay/operation_payloads.dart';
import '../models/relay/payload_crypto.dart';
import '../models/relay/property_value_shapes.dart';
import '../models/relay/relay_requests.dart';
import '../models/relay/store_errors.dart';
import '../models/sync_v2.dart';
import './hlc_clock.dart';
import './keyring_crypto.dart';
import './relay_appliers.dart';
import './store_change_bus.dart';
import './undo_capture.dart';
import './undo_journal.dart';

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
    int? snapshotChunkThreshold,
    int? snapshotPartSize,
    int? snapshotUploadLimit,
    int? snapshotCompactThreshold,
    int? snapshotSelfHealBehindOps,
    bool Function()? autoUploadGate,
    this.snapshotUploadEnabled = false,
    this.onKeyEpochRotate,
    this.onDiagnostic,
    double Function()? outboxJitter,
  }) : _database = database,
       _outbox = RelayOutboxRepository(database, jitter: outboxJitter),
       _watermarks = SyncWatermarkRepository(database),
       _cache = NodeCacheRepository(database),
       _clock = HlcClock(),
       _relay = RelayClient(dio: dio),
       _snapshotChunkThreshold = snapshotChunkThreshold ?? 48 * 1024 * 1024,
       _snapshotPartSize = snapshotPartSize ?? 64 * 1024 * 1024,
       _snapshotUploadLimit = snapshotUploadLimit ?? 256 * 1024 * 1024,
       _snapshotSelfHealBehindOps = snapshotSelfHealBehindOps ?? 10000,
       _autoUploadGate = autoUploadGate ?? _allowAutoUpload;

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

  /// Optional catch-up progress listener, invoked once per catch-up page
  /// with the envelopes applied so far and the total expected
  /// (applied + the server's totalRemaining).
  void Function(SyncPullProgress progress)? onPullProgress;

  /// Optional snapshot-download progress listener (received bytes, total
  /// bytes when the server sent a content-length) — a first-sync restore
  /// downloads hundreds of MB, and the sync chrome shows real progress
  /// instead of a silent indeterminate wait.
  void Function(int received, int? total)? onSnapshotProgress;

  /// The number of outbox envelopes waiting to be pushed (the sync status
  /// surface's "changes waiting to send" count).
  Future<int> pendingOutboxCount() async {
    await _ensureOutboxReady();
    return (await _outbox.pending()).length;
  }

  /// Test hook: overrides the WS connector used by [startRealtime] so tests
  /// can script fake connections without a live socket.
  WsConnector? wsConnectorOverride;

  RelayWsClient? _ws;
  Future<void>? _pullFlight;
  bool get _pullInFlight => _pullFlight != null;
  final _wsBuffer = <_WsOpsFrame>[];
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

  /// Checkpoint upload gate. Defaults to false while the local snapshot
  /// exporter is not a canonical full-schema image. Only affects snapshot
  /// publishing — normal outbox flush, catch-up pull, and realtime apply run
  /// identically regardless of this flag.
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

  Future<void> setWorkspaceId(String workspaceId) async {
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
  void _notifyStoreChanged() => StoreChangeBus.instance.notify();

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
  /// A typed applier failure ([StoreError]) skips the apply with a log (the
  /// live-apply rule; a permanently invalid op quarantines at push time)
  /// — never swallowed silently.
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
      await _applyAndRecordLocal([envelope]);
      affected.addAll(op.affectedNodeIds);
    }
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
  /// [_applyLocalAndRecord]). Idempotent, so the post-push re-apply and the
  /// server echo (recorded via replace) stay harmless.
  Future<void> _applyAndRecordLocal(List<OperationEnvelope> envelopes) async {
    final appliers = RelayAppliers(_cache);
    for (final envelope in envelopes) {
      try {
        await appliers.apply(envelope);
        await _recordOperations([envelope], isLocal: true);
      } on StoreError catch (e) {
        debugPrint(
          'SyncV2Service: local apply skipped ${envelope.id} '
          '(${envelope.opType}): $e',
        );
      }
    }
    _notifyStoreChanged();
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
  Future<SyncV2CycleResult> syncCycle() async {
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
  }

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

    if (await _cache.shouldReindexSearch()) {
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

  /// Applies locally produced envelopes to the cache right away so local
  /// edits (page titles, new pages) are visible without waiting for the next
  /// pull echo, and records them as locally applied. Re-application of the
  /// echo is safe: appliers are row-LWW / first-create-wins idempotent.
  Future<void> _applyLocalAndRecord(List<OperationEnvelope> envelopes) async {
    final appliers = RelayAppliers(_cache);
    for (final envelope in envelopes) {
      await appliers.apply(envelope);
    }
    await _recordOperations(envelopes, isLocal: true);
    await _updatePushWatermark(envelopes);
    _notifyStoreChanged();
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
  Future<void> pull() {
    if (serverless) return Future.value();
    // Coalesce concurrent callers (workspace-entry, connectivity/lifecycle,
    // pull-to-refresh, WS-hello) onto ONE flight: every caller awaits the
    // same pull instead of returning early while a background pull runs.
    final inFlight = _pullFlight;
    if (inFlight != null) return inFlight;
    final flight = _runPull();
    _pullFlight = flight;
    return flight;
  }

  Future<void> _runPull() async {
    try {
      final workspaceId = await getWorkspaceId();
      if (workspaceId == null) return;
      final pulled = await _pullGeneration(workspaceId, requeuePending: true);
      await _maybeAutoUploadSnapshot(pulled.meta, pulled.received);
      if (_rebuildRequested) {
        await runVerifiedRebuild();
      }
    } finally {
      _pullFlight = null;
      // Frames buffered while catch-up ran apply now; id-dedupe makes the
      // overlap harmless.
      await _drainWsBuffer();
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
  }) async {
    final snapshot = await _relay.latestSnapshot(workspaceId);
    var localEpoch = await _watermarks.getRestoreEpoch(workspaceId);

    var resynced = false;
    if (snapshot.restoreEpoch != localEpoch) {
      // Server restored/rebuilt: park unsent ops (the outbox survives the
      // wipe), drop the derived state, and resync from seq 0.
      await _cache.clear();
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
    final replaying =
        depth > 0 ||
        resynced ||
        await _watermarks.getRebuildPending(workspaceId);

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
      if (snapshot.storeSchemaVersion == null ||
          snapshot.storeSchemaVersion != canonicalSnapshotFormatVersion) {
        throw SyncV2Exception(
          'relay snapshot up to seq ${snapshot.upToSeq} refused: '
          '${snapshot.storeSchemaVersion == null ? 'pre-canonical checkpoint (no storeSchemaVersion)' : 'unsupported storeSchemaVersion ${snapshot.storeSchemaVersion} (supported: $canonicalSnapshotFormatVersion)'} — '
          'local store, cursor, and outbox left unchanged',
        );
      }
      final tempDir = await getTemporaryDirectory();
      final stamp = DateTime.now().millisecondsSinceEpoch;
      final sealedPath = join(tempDir.path, 'notees_snapshot_$stamp.sealed');
      final plainPath = join(tempDir.path, 'notees_snapshot_$stamp.db');
      try {
        await _relay.downloadSnapshotData(
          workspaceId: workspaceId,
          destinationPath: sealedPath,
          onProgress: (received, total) =>
              onSnapshotProgress?.call(received, total),
        );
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
          try {
            final snapshotKey =
                _keyringCrypto?.keyring.epochKeys[snapshot.keyEpoch] ??
                _workspaceKey!;
            await decryptBytesToFile(snapshotKey, sealedPath, plainPath);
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

          final rejection = await _snapshotImageRejectionReason(
            plainPath,
            snapshot.storeSchemaVersion,
          );
          if (rejection != null) {
            throw SyncV2Exception(
              'relay snapshot up to seq ${snapshot.upToSeq} refused: $rejection — '
              'local store, cursor, and outbox left unchanged',
            );
          } else {
            await _cache.restoreFromSnapshotFile(plainPath, workspaceId);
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

    final appliers = RelayAppliers(_cache);
    var maxHlc = lastReceived;
    var appliedOps = 0;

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
        );
        if (legacyPage.envelopes.isNotEmpty) {
          final opened = await _decryptLegacyForApply(legacyPage.envelopes);
          final stats = await _applyOpenedEnvelopes(appliers, opened);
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
          if (verifiedSeq >= pageStart) {
            verifiedSeq = cursorSeq;
            await _watermarks.setVerifiedSeq(workspaceId, verifiedSeq);
          }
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

    // Apply and persist the cursor page by page: a mid-page throw then only
    // re-fetches the remaining pages, and already-recorded envelope ids are
    // deduped on apply.
    while (true) {
      final response = await _relay.catchUp(
        workspaceId: workspaceId,
        afterSeq: cursorSeq,
      );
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
        final stats = await _applyServerEnvelopes(appliers, response.envelopes);
        appliedOps += stats.applied;
        if (stats.maxHlc.compareTo(maxHlc) > 0) maxHlc = stats.maxHlc;
      }
      onPullProgress?.call(
        SyncPullProgress(
          applied: appliedOps,
          total: appliedOps + response.totalRemaining,
        ),
      );
      final next = response.nextAfterSeq;
      if (next != null && next > cursorSeq) {
        final pageStart = cursorSeq;
        cursorSeq = next;
        // Catch-up pages verify content only as a contiguous extension of an
        // already-verified base (`@notees/sync` verifiedSeq parity).
        if (verifiedSeq >= pageStart) {
          verifiedSeq = cursorSeq;
          await _watermarks.setVerifiedSeq(workspaceId, verifiedSeq);
        }
      }
      await _watermarks.setReceived(
        workspaceId,
        maxHlc,
        restoreEpoch: localEpoch,
        cursorSeq: cursorSeq,
      );
      // On the final page nextAfterSeq is still set to the last envelope's
      // seq, so the cursor persisted above covers the tail. A null cursor
      // with hasMore would loop forever; break defensively.
      if (!response.hasMore || next == null) break;
    }
    _clock.update(maxHlc);

    // A wiped replay (epoch resync or verified rebuild) that applied every
    // surviving envelope with zero quarantines re-verified the head and may
    // publish a fresh checkpoint.
    if (replaying && verifiedSeq < cursorSeq && !hasQuarantinedEnvelopes) {
      verifiedSeq = cursorSeq;
      await _watermarks.setVerifiedSeq(workspaceId, verifiedSeq);
    }
    if (await _watermarks.getRebuildPending(workspaceId) &&
        verifiedSeq >= cursorSeq) {
      await _watermarks.setRebuildPending(workspaceId, false);
    }

    if (await _cache.shouldReindexSearch()) {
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

  /// Shared remote-apply path (catch-up pages and buffered WS ops frames):
  /// dedupe against envelopes already applied from the server, apply through
  /// the appliers, record, and track the HLC watermark. Locally produced
  /// envelopes (is_local = 1) are NOT deduped here: they are applied to the
  /// cache on flush, and re-applying the echo is harmless — the appliers are
  /// row-LWW / first-create-wins idempotent.
  ///
  /// E2EE boundary (the single remote-apply chokepoint): `$e` envelopes are
  /// decrypted before the appliers see them (a decrypt failure is real
  /// corruption and throws). The wire path always holds a key — custody
  /// resolves or refuses loud before a server-attached sync runs; only the
  /// serverless local mode can see a null key, where a sealed envelope fails
  /// loud instead of silently skipping (the data is present but unreadable).
  Future<_ApplyStats> _applyServerEnvelopes(
    RelayAppliers appliers,
    List<WireEnvelope> envelopes,
  ) async {
    final batch = await _decryptWireForApply(envelopes);
    return _applyOpenedEnvelopes(appliers, batch);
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
    final Database db = await NodeCacheRepository.snapshotDbOpener(plainPath);
    try {
      return await verifyCanonicalConnection(db);
    } catch (error) {
      return 'cannot read canonical snapshot manifest: $error';
    } finally {
      await db.close();
    }
  }

  Future<_ApplyStats> _applyOpenedEnvelopes(
    RelayAppliers appliers,
    List<OperationEnvelope> batch,
  ) async {
    var applied = 0;
    var maxHlc = const Hlc(physical: 0, logical: 0);
    final knownIds = await _appliedOperationIds(
      batch.map((e) => e.id).toList(),
    );
    for (final envelope in batch) {
      if (knownIds.contains(envelope.id)) continue;
      if (envelope.opType == 'workspace.key.rotate') {
        final newEpoch = envelope.payload['newEpoch'];
        final currentEpoch = _keyringCrypto?.activeEpoch ?? _activeKeyEpoch;
        if (newEpoch is int && newEpoch > currentEpoch) {
          onKeyEpochRotate?.call(
            newEpoch,
            envelope.payload['reason'] as String? ?? 'manual',
          );
        }
      }
      try {
        final didApply = await appliers.apply(envelope);
        await _recordOperations([envelope], isLocal: false);
        if (didApply) applied++;
      } on StoreError catch (e) {
        // Typed applier failure (cycle, move guard, placement CHECK,
        // payload validation): fail loud, and do NOT consume the
        // envelope id — a later pull re-applies it, and a wipe resyncs
        // the prefix deterministically (mirrors the TS store, where a
        // thrown apply rolls back with the dedupe record).
        debugPrint(
          'SyncV2Service: skipping ${envelope.id} (${envelope.opType}): $e',
        );
        continue;
      }
      if (envelope.hlc.compareTo(maxHlc) > 0) {
        maxHlc = envelope.hlc;
      }
    }
    if (applied > 0) _notifyStoreChanged();
    return (applied: applied, maxHlc: maxHlc);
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
    if (keyring != null) {
      return Future.wait(envelopes.map((e) => keyring.decryptEnvelope(e)));
    }
    return Future.wait(envelopes.map((e) => decryptEnvelope(key, e)));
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
  /// `relay_operations` log (server + local ops, HLC-ordered) through the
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
  /// (server + local), HLC-ordered with the rowid tiebreak for a
  /// deterministic replay of same-HLC ops.
  Future<List<Map<String, dynamic>>> _operationsArchive(
    String workspaceId,
  ) async {
    final db = await _database.database;
    return db.rawQuery(
      'SELECT * FROM relay_operations WHERE workspace_id = ? '
      'ORDER BY hlc_physical ASC, hlc_logical ASC, rowid ASC',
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
  /// catch-up (op-id dedupe makes the overlap harmless). Live frames never
  /// advance the seq cursor — the socket is an accelerator only; a dropped
  /// socket is indistinguishable from a delayed one and the cursor covers
  /// the gap on the next pull.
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
    await _maybeAutoUploadSnapshot(pulled.meta, pulled.received);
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
    if (_pullInFlight) return;
    while (_wsBuffer.isNotEmpty && !_pullInFlight) {
      final frame = _wsBuffer.removeAt(0);
      try {
        final envelopes = [
          for (final raw in frame.envelopes) WireEnvelope.fromJson(raw),
        ];
        final stats = await _applyServerEnvelopes(
          RelayAppliers(_cache),
          envelopes,
        );
        if (stats.maxHlc.physical > 0) {
          _clock.update(stats.maxHlc);
        }
        final workspaceId = await getWorkspaceId();
        if (workspaceId != null && frame.seqs.isNotEmpty) {
          final cursor = await _watermarks.getCursorSeq(workspaceId);
          final verified = await _watermarks.getVerifiedSeq(workspaceId);
          final frameSeqs = [
            for (final env in envelopes)
              if (frame.seqs[env.id] case final int seq) seq,
          ];
          if (frameSeqs.isNotEmpty) {
            final minSeq = frameSeqs.reduce((a, b) => a < b ? a : b);
            final rawMax = frameSeqs.reduce((a, b) => a > b ? a : b);
            final maxSeq = rawMax < cursor ? rawMax : cursor;
            if (minSeq <= verified + 1 && verified < maxSeq) {
              await _watermarks.setVerifiedSeq(workspaceId, maxSeq);
            }
          }
        }
      } on FormatException catch (e) {
        // Unparseable frame: drop the remaining buffer — unapplied frames
        // never advanced the cursor, so the next pull re-fetches them
        // through catch-up (legacy buffer-drop semantics).
        _wsBuffer.clear();
        debugPrint('SyncV2Service: dropping WS buffer after $e');
        return;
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
      await _maybeAutoUploadSnapshot(pulled.meta, pulled.received);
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
    final upToSeq = await _watermarks.getCursorSeq(workspaceId);
    final uploaded = await _uploadSnapshotPipeline(workspaceId, upToSeq);
    if (!uploaded) return false;
    await _watermarks.setUploadedSnapshotSeq(workspaceId, upToSeq);
    return true;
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
    Hlc receivedHlc,
  ) async {
    if (!snapshotUploadEnabled) {
      _reportSnapshotUploadDisabledOnce();
      return;
    }
    if (serverless) return;
    final workspaceId = await getWorkspaceId();
    if (workspaceId == null) return;
    if (hasQuarantinedEnvelopes) {
      if (!_snapshotQuarantineReported) {
        _snapshotQuarantineReported = true;
        debugPrint(
          'SyncV2Service: snapshot upload skipped: the local projection '
          'carries quarantined envelopes — uploading would spread the '
          'divergence. Wipe the local store to rehydrate cleanly.',
        );
      }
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
        !meta.hasSnapshot || cursorSeq > (meta.upToSeq ?? 0);
    final uploaded = await _watermarks.getUploadedSnapshotSeq(workspaceId);
    final newerThanUploaded = uploaded == null || cursorSeq > uploaded;
    if (!newerThanServer || !newerThanUploaded) return;
    if (!_autoUploadGate()) return;
    try {
      final uploaded = await _uploadSnapshotPipeline(workspaceId, cursorSeq);
      if (!uploaded) return; // size-rule skip: no watermark, flags stay.
      await _watermarks.setUploadedSnapshotSeq(workspaceId, cursorSeq);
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

  /// The file-based upload pipeline shared by the explicit trigger and the
  /// auto-upload: build the image in a temp file → compact at the web
  /// threshold → seal (keyed) → size-rule the transport (single PUT streamed
  /// from disk ≤48 MiB, 64 MiB multipart parts above; ≥256 MiB sealed skips
  /// with a warn-once) → temp cleanup in a `finally`. Peak RAM ≈ 2× part
  /// size, not ~3× the image. Returns whether an upload actually happened
  /// (a size-rule skip returns false so the caller does not advance the
  /// watermark).
  Future<bool> _uploadSnapshotPipeline(String workspaceId, int upToSeq) async {
    final tempDir = await getTemporaryDirectory();
    final stamp = DateTime.now().millisecondsSinceEpoch;
    final sealedPath = join(
      tempDir.path,
      'notees_snapshot_upload_$stamp.sealed',
    );
    try {
      final buildPath = await _cache.buildV2SnapshotFile(workspaceId);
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
        await encryptBytesToFile(_workspaceKey!, buildPath, sealedPath);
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

  /// Whether the local projection carries quarantined envelopes. Mobile has
  /// no quarantine concept today (failed envelopes are left unrecorded for
  /// re-apply), so this is always false — the snapshot auto-upload's
  /// quarantine gate (sync-engine.ts parity) plugs in here when a quarantine
  /// list exists.
  bool get hasQuarantinedEnvelopes => false;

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
  final bool Function() _autoUploadGate;

  /// Ids from [ids] already recorded as applied from the server.
  Future<Set<String>> _appliedOperationIds(List<String> ids) async {
    if (ids.isEmpty) return const {};
    final db = await _database.database;
    final placeholders = ids.map((_) => '?').join(',');
    final rows = await db.rawQuery(
      'SELECT id FROM relay_operations WHERE is_local = 0 AND id IN ($placeholders)',
      ids,
    );
    return rows.map((r) => r['id'] as String).toSet();
  }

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
      client: 'flutter',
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
  }) async {
    if (envelopes.isEmpty) return;
    final db = await _database.database;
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
