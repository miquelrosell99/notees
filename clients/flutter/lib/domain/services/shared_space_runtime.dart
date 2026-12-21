import 'dart:async';
import 'dart:convert';

import 'package:crypto/crypto.dart';
import 'package:dio/dio.dart';
import 'package:flutter/foundation.dart';
import 'package:uuid/uuid.dart';

import '../../core/crypto/crypto_custody.dart';
import '../../data/local/app_database.dart';
import '../../data/repositories/shared_space_asset_copier.dart';
import '../../data/repositories/shared_space_local_store.dart';
import '../../data/repositories/shared_space_projection_repository.dart';
import '../../data/repositories/shared_space_repository.dart';
import '../../data/repositories/workspace_repository.dart';
import '../models/relay/hlc.dart';
import '../models/relay/operation_envelope.dart';
import '../models/relay/payload_crypto.dart';
import 'keyring_crypto.dart';
import 'shared_space_mirror.dart';
import 'shared_space_runner.dart';
import 'store_change_bus.dart';
import 'sync_v2_service.dart';

class SharedSpaceMirrorStatus {
  const SharedSpaceMirrorStatus({
    required this.leader,
    this.mode,
    this.expiresAt,
    this.lastError,
    this.rejected = const [],
  });

  final bool leader;
  final String? mode;
  final int? expiresAt;
  final String? lastError;
  final List<SharedSpaceMirrorRejectedInput> rejected;
}

class SharedSpaceRuntime extends ChangeNotifier {
  SharedSpaceRuntime({
    required this._source,
    required Dio dio,
    required this._ownerUserId,
    SharedSpaceRepository? repository,
    FutureOr<AppDatabase> Function(String workspaceId)? targetDatabaseFactory,
    this._leaderRenewInterval = const Duration(seconds: 10),
  }) : _dio = dio,
       _repository = repository ?? SharedSpaceRepository(dio: dio),
       _targetDatabaseFactory =
           targetDatabaseFactory ?? AppDatabase.forWorkspace;

  final SyncV2Service _source;
  final Dio _dio;
  final String _ownerUserId;
  final SharedSpaceRepository _repository;
  final FutureOr<AppDatabase> Function(String) _targetDatabaseFactory;
  final Duration _leaderRenewInterval;
  final _mirrors = <String, _LiveMirror>{};
  final _errors = <String, String>{};
  var _spaces = <SharedSpaceRecord>[];
  var _closed = false;

  List<SharedSpaceRecord> get spaces => List.unmodifiable(_spaces);

  SharedSpaceMirrorStatus? status(String sharedSpaceId) {
    final mirror = _mirrors[sharedSpaceId];
    if (mirror == null) {
      final error = _errors[sharedSpaceId];
      return error == null
          ? null
          : SharedSpaceMirrorStatus(leader: false, lastError: error);
    }
    return SharedSpaceMirrorStatus(
      leader: mirror.lease != null,
      mode: mirror.runner.mode,
      expiresAt: mirror.lease?.expiresAt,
      lastError: mirror.lastError,
      rejected: mirror.runner.getRejectedInputs(),
    );
  }

  Future<void> refresh() async {
    final sourceId = await _sourceWorkspaceId();
    _spaces = await _repository.list(sourceId);
    for (final record in _spaces.where((record) => record.revokedAt == null)) {
      if (_mirrors.containsKey(record.id)) continue;
      try {
        await _openMirror(record);
        _errors.remove(record.id);
      } catch (error) {
        _errors[record.id] = '$error';
      }
    }
    _notify();
  }

  Future<SharedSpaceRecord> create(String rootNodeId, String mode) async {
    if (mode != 'read' && mode != 'read-write') {
      throw ArgumentError.value(mode, 'mode', 'must be read or read-write');
    }
    final sourceId = await _sourceWorkspaceId();
    final existing = _spaces.any(
      (record) => record.rootNodeId == rootNodeId && record.revokedAt == null,
    );
    if (existing) {
      throw StateError('This page already has an active shared space');
    }
    final local = SharedSpaceLocalStore(_source.database, sourceId);
    var creation = await local.loadCreation(rootNodeId);
    if (creation == null) {
      final errors = await _source.flush();
      if (errors.isNotEmpty) throw StateError(errors.join('\n'));
      final projection = await SharedSpaceProjectionRepository(
        _source.database,
      ).authoredProjection(sourceId, rootNodeId);
      final master = currentMasterKey();
      if (master == null) {
        throw StateError(
          'Shared-space creation requires the unlocked account key',
        );
      }
      final targetKey = generateWorkspaceKey();
      creation = SharedSpaceCreationRecord(
        projection: projection,
        scope: SharedSpaceMirrorScope(
          sharedNodeIds: [
            for (final node in projection.nodes)
              node.create['objectId'] as String,
          ],
          supportClassIds: [
            for (final support in projection.classes)
              support.create['classId'] as String,
          ],
          supportPropertySchemaIds: [
            for (final schema in projection.propertySchemas)
              schema['propertySchemaId'] as String,
          ],
          supportCollectionIds: [
            for (final collection in projection.collections)
              collection.create['objectId'] as String,
          ],
          propertyValueTypes: projection.propertyValueTypes,
        ),
        sourceCursor: await _latestCursor(sourceId),
        projectedAt: DateTime.now().millisecondsSinceEpoch,
        targetWorkspaceId: const Uuid().v7(),
        targetCreated: false,
        wrappedKey: await wrapWorkspaceKey(master, targetKey),
        ownerUserId: _ownerUserId,
        mode: mode,
        assetUploads: const {},
      );
      await local.saveCreation(rootNodeId, creation);
    }
    if (!creation.targetCreated) {
      final root = await _source.getCachedNode(rootNodeId);
      try {
        await WorkspaceRepository(dio: _dio).createWorkspace(
          name: 'Shared ${root?.displayName ?? rootNodeId}',
          id: creation.targetWorkspaceId,
          wrappedKey: creation.wrappedKey,
        );
      } on DioException catch (error) {
        if (error.response?.statusCode != 409) rethrow;
      }
      creation = creation.copyWith(targetCreated: true);
      await local.saveCreation(rootNodeId, creation);
    }
    final targetKeyring = await _targetKeyring(creation);
    creation = await _uploadPendingAssets(creation, targetKeyring);
    var record = _spaces.cast<SharedSpaceRecord?>().firstWhere(
      (candidate) =>
          candidate?.sharedWorkspaceId == creation!.targetWorkspaceId &&
          candidate?.revokedAt == null,
      orElse: () => null,
    );
    record ??= await _repository.create(
      sourceWorkspaceId: sourceId,
      rootNodeId: rootNodeId,
      sharedWorkspaceId: creation.targetWorkspaceId,
    );
    final mirror = await _openMirror(
      record,
      creation: creation,
      targetKeyring: targetKeyring,
    );
    if (mirror.lease == null) {
      throw StateError(
        mirror.lastError ?? 'Shared-space leader acquisition failed',
      );
    }
    await refresh();
    return record;
  }

  Future<void> revoke(String sharedSpaceId) async {
    await _closeMirror(sharedSpaceId);
    await _repository.revoke(sharedSpaceId);
    await refresh();
  }

  Future<void> close() async {
    _closed = true;
    for (final id in _mirrors.keys.toList()) {
      await _closeMirror(id);
    }
  }

  Future<String> _sourceWorkspaceId() async {
    final id = await _source.getWorkspaceId();
    if (id == null) throw StateError('Open a workspace before sharing');
    return id;
  }

  Future<int> _latestCursor(String workspaceId) async {
    final workspaces = await WorkspaceRepository(dio: _dio).listWorkspaces();
    final workspace = workspaces.cast<Workspace?>().firstWhere(
      (candidate) => candidate?.uuid == workspaceId,
      orElse: () => null,
    );
    if (workspace == null) {
      throw StateError('shared-space latestSeq returned no valid watermark');
    }
    return workspace.latestSeq;
  }

  Future<WorkspaceKeyring> _sourceKeyring() async {
    final installed = _source.keyringCrypto?.keyring;
    if (installed != null) return installed;
    final resolved = await resolveWorkspaceKeyring(
      _dio,
      await _sourceWorkspaceId(),
    );
    if (resolved != null) {
      _source.keyringCrypto = resolved;
      return resolved.keyring;
    }
    final active = activeWorkspaceKeyring;
    if (active == null) throw StateError('Source key custody is unavailable');
    return active;
  }

  Future<WorkspaceKeyring> _targetKeyring(
    SharedSpaceCreationRecord creation,
  ) async {
    final resolved = await resolveWorkspaceKeyring(
      _dio,
      creation.targetWorkspaceId,
    );
    if (resolved != null) return resolved.keyring;
    final master = currentMasterKey();
    if (master == null) throw StateError('Target key custody is unavailable');
    return WorkspaceKeyring(
      activeEpoch: 0,
      epochKeys: {0: await unwrapWorkspaceKey(master, creation.wrappedKey)},
    );
  }

  Future<SharedSpaceCreationRecord> _uploadPendingAssets(
    SharedSpaceCreationRecord creation,
    WorkspaceKeyring targetKeyring,
  ) async {
    final sourceKeyring = await _sourceKeyring();
    final scope = _scopeCopy(creation.scope);
    final uploads = {...creation.assetUploads};
    for (final entry in creation.projection.assets.entries) {
      if (uploads[entry.key]?.uploaded == true) continue;
      final copied = await SharedSpaceAssetCopier(dio: _dio).copy(
        sourceWorkspaceId: await _sourceWorkspaceId(),
        targetWorkspaceId: creation.targetWorkspaceId,
        sourceAssetId: entry.key,
        info: entry.value,
        sourceKeyring: sourceKeyring,
        targetKeyring: targetKeyring,
      );
      uploads[entry.key] = copied;
      scope.assetIds[entry.key] = copied.asset.assetId;
      scope.assetMetadata[entry.key] = SharedSpaceAssetMetadata(
        hash: entry.value.hash,
        size: entry.value.size,
      );
      scope.assetMetadata[copied.asset.assetId] = SharedSpaceAssetMetadata(
        hash: copied.asset.hash,
        size: copied.asset.size,
      );
      creation = creation.copyWith(scope: scope, assetUploads: uploads);
      await SharedSpaceLocalStore(
        _source.database,
        await _sourceWorkspaceId(),
      ).saveCreation(
        creation.projection.nodes.first.create['objectId'] as String,
        creation,
      );
    }
    return creation;
  }

  Future<_LiveMirror> _openMirror(
    SharedSpaceRecord record, {
    SharedSpaceCreationRecord? creation,
    WorkspaceKeyring? targetKeyring,
  }) async {
    final existing = _mirrors[record.id];
    if (existing != null) return existing;
    final local = SharedSpaceLocalStore(
      _source.database,
      record.sourceWorkspaceId,
    );
    creation ??= await local.loadCreation(record.rootNodeId);
    final persisted = await local.loadRunner(record.id);
    final scope = persisted?.scope ?? creation?.scope;
    if (scope == null) {
      throw StateError(
        'Shared space ${record.id} has no bootstrap scope on this device',
      );
    }
    targetKeyring ??= creation != null
        ? await _targetKeyring(creation)
        : await _existingTargetKeyring(record.sharedWorkspaceId);
    final sourceKeyring = await _sourceKeyring();
    final targetDatabase = await _targetDatabaseFactory(
      record.sharedWorkspaceId,
    );
    final target = SyncV2Service(
      database: targetDatabase,
      dio: _dio,
      clientId: _source.clientId,
    );
    await target.setWorkspaceId(record.sharedWorkspaceId);
    target.actorId = _source.actorId;
    target.keyringCrypto = KeyringCrypto(targetKeyring);
    if (persisted != null) {
      try {
        await target.pull();
      } on DioException {
        // Durable queues and catch-up remain the offline recovery path.
      }
    }
    final sourceIds = await _listSourceNodeIds();
    final runnerStore = _PreferenceRunnerStore(
      local,
      record.id,
      persisted ??
          SharedSpaceMirrorPersistedState(
            mirror: SharedSpaceMirrorState(),
            scope: scope,
            cursors: {
              'source':
                  creation?.sourceCursor ??
                  await _latestCursor(record.sourceWorkspaceId),
              'shared': await _latestCursor(record.sharedWorkspaceId),
            },
            incoming: [],
            outgoing: [],
            rejected: {},
            nextSequence: 0,
            bootstrapped: false,
            mode: creation?.mode ?? 'read',
          ),
    );
    late final _LiveMirror mirror;
    final runner = await SharedSpaceMirrorRunner.open(
      sourceSession: _SyncMirrorSession(_source),
      sharedSession: _SyncMirrorSession(target),
      config: SharedSpaceMirrorConfig(
        sourceWorkspaceId: record.sourceWorkspaceId,
        sharedWorkspaceId: record.sharedWorkspaceId,
        rootNodeId: record.rootNodeId,
        sharedNodeIds: scope.sharedNodeIds,
        sourceNodeIds: sourceIds,
        supportClassIds: scope.supportClassIds,
        supportPropertySchemaIds: scope.supportPropertySchemaIds,
        supportCollectionIds: scope.supportCollectionIds,
        assetIds: scope.assetIds,
        assetMetadata: scope.assetMetadata,
        propertyValueTypes: scope.propertyValueTypes,
        sourceNodeIdsResolver: () => mirror.sourceNodeIds,
        allocateEnvelopeId: (_, _) => const Uuid().v7(),
        placeholderId: _placeholderId,
      ),
      store: runnerStore,
      mode: creation?.mode ?? persisted?.mode ?? 'read',
      resolveScope: (direction, envelope, current) =>
          _resolveLiveScope(mirror, direction, envelope, current),
      onError: (error) {
        mirror.lastError = '$error';
        _notify();
      },
    );
    mirror = _LiveMirror(
      record: record,
      runner: runner,
      target: target,
      targetDatabase: targetDatabase,
      sourceKeyring: sourceKeyring,
      targetKeyring: targetKeyring,
      sourceNodeIds: sourceIds,
      leaderId: '${_source.clientId}:${record.id}:${const Uuid().v7()}',
    );
    _mirrors[record.id] = mirror;
    try {
      await _acquireLeader(mirror, startRunner: false);
      if (mirror.lease != null && !runner.getState().bootstrapped) {
        final pending = creation ?? await local.loadCreation(record.rootNodeId);
        if (pending == null) {
          throw StateError(
            'Shared space ${record.id} has no durable bootstrap plan',
          );
        }
        final refreshedTarget = await _targetKeyring(pending);
        mirror.targetKeyring = refreshedTarget;
        final uploaded = await _uploadPendingAssets(pending, refreshedTarget);
        await runner.refreshScope(uploaded.scope);
        await runner.bootstrap(
          uploaded.projection,
          (input) => OperationEnvelope(
            id: const Uuid().v7(),
            workspaceId: record.sourceWorkspaceId,
            actorId: record.ownerUserId,
            deviceId: 'shared-space-bootstrap',
            client: 'shared-space-bootstrap',
            hlc: Hlc(
              physical: uploaded.projectedAt - 1 < 0
                  ? 0
                  : uploaded.projectedAt - 1,
              logical: input.sequence,
            ),
            affectedNodeIds: input.affectedNodeIds,
            opType: input.opType,
            timestamp: DateTime.fromMillisecondsSinceEpoch(
              uploaded.projectedAt,
              isUtc: true,
            ).toIso8601String(),
            payload: input.payload,
          ),
        );
        await local.deleteCreation(record.rootNodeId);
      }
      if (mirror.lease != null) runner.start();
      return mirror;
    } catch (_) {
      await _closeMirror(record.id);
      rethrow;
    }
  }

  Future<WorkspaceKeyring> _existingTargetKeyring(String workspaceId) async {
    final resolved = await resolveWorkspaceKeyring(_dio, workspaceId);
    if (resolved == null) {
      throw StateError('Shared target key custody is unavailable');
    }
    return resolved.keyring;
  }

  Future<List<String>> _listSourceNodeIds() async {
    final db = await _source.database.database;
    final rows = await db.query(
      'node_cache',
      columns: ['uuid'],
      orderBy: 'uuid',
    );
    return [for (final row in rows) row['uuid'] as String];
  }

  Future<SharedSpaceMirrorScope> _resolveLiveScope(
    _LiveMirror mirror,
    String direction,
    OperationEnvelope envelope,
    SharedSpaceMirrorScope scope,
  ) async {
    final referenced = _envelopeAssetIds(envelope, scope);
    if (referenced.isEmpty) return scope;
    final planned = _scopeCopy(scope);
    for (final id in referenced) {
      if (direction == 'source-to-shared' &&
          !planned.assetIds.containsKey(id)) {
        planned.assetIds[id] = const Uuid().v7();
      }
      if (direction == 'shared-to-source' &&
          !planned.assetIds.values.contains(id)) {
        planned.assetIds[const Uuid().v7()] = id;
      }
    }
    mirror.sourceNodeIds = await _listSourceNodeIds();
    try {
      final plan = planSharedSpaceMirror(
        direction,
        envelope,
        SharedSpaceMirrorConfig(
          sourceWorkspaceId: mirror.record.sourceWorkspaceId,
          sharedWorkspaceId: mirror.record.sharedWorkspaceId,
          rootNodeId: mirror.record.rootNodeId,
          sharedNodeIds: planned.sharedNodeIds,
          sourceNodeIds: mirror.sourceNodeIds,
          supportClassIds: planned.supportClassIds,
          supportPropertySchemaIds: planned.supportPropertySchemaIds,
          supportCollectionIds: planned.supportCollectionIds,
          assetIds: planned.assetIds,
          assetMetadata: planned.assetMetadata,
          propertyValueTypes: planned.propertyValueTypes,
          sourceNodeIdsResolver: () => mirror.sourceNodeIds,
          allocateEnvelopeId: (_, _) => const Uuid().v7(),
          placeholderId: _placeholderId,
        ),
        mirror.runner.getState().mirror,
      );
      if (plan.kind != 'converted') return scope;
    } catch (_) {
      return scope;
    }
    final forward = direction == 'source-to-shared';
    for (final id in referenced) {
      final mapped = forward
          ? scope.assetIds.containsKey(id)
          : scope.assetIds.values.contains(id);
      if (mapped) continue;
      final info = await _assetInfo(envelope.workspaceId, id);
      final copied = await SharedSpaceAssetCopier(dio: _dio).copy(
        sourceWorkspaceId: envelope.workspaceId,
        targetWorkspaceId: forward
            ? mirror.record.sharedWorkspaceId
            : mirror.record.sourceWorkspaceId,
        sourceAssetId: id,
        info: info,
        sourceKeyring: forward ? mirror.sourceKeyring : mirror.targetKeyring,
        targetKeyring: forward ? mirror.targetKeyring : mirror.sourceKeyring,
      );
      if (forward) {
        scope.assetIds[id] = copied.asset.assetId;
      } else {
        scope.assetIds[copied.asset.assetId] = id;
      }
      scope.assetMetadata[copied.asset.assetId] = SharedSpaceAssetMetadata(
        hash: copied.asset.hash,
        size: copied.asset.size,
      );
      await mirror.runner.checkpointScope(_scopeCopy(scope));
    }
    return scope;
  }

  Future<SharedSpaceAssetInfo> _assetInfo(
    String workspaceId,
    String assetId,
  ) async {
    final response = await _dio.get<Map<String, dynamic>>(
      '/assets/$assetId/info',
      options: Options(headers: {'X-Workspace-Id': workspaceId}),
    );
    final json = response.data!;
    return SharedSpaceAssetInfo(
      assetId: assetId,
      hash: json['hash'] as String,
      mimeType: json['mimeType'] as String? ?? 'application/octet-stream',
      size: (json['size'] as num).toInt(),
      originalName: json['originalName'] as String? ?? 'asset',
    );
  }

  Set<String> _envelopeAssetIds(
    OperationEnvelope envelope,
    SharedSpaceMirrorScope scope,
  ) {
    final ids = <String>{};
    void visit(dynamic value, bool assetNodes) {
      if (value is List) {
        for (final entry in value) {
          visit(entry, assetNodes);
        }
        return;
      }
      if (value is! Map) return;
      for (final entry in value.entries) {
        if ((entry.key == 'assetId' ||
                entry.key == 'coverAssetId' ||
                entry.key == 'bannerAssetId') &&
            entry.value is String) {
          ids.add(entry.value as String);
        } else if (assetNodes &&
            entry.key == 'nodeId' &&
            entry.value is String) {
          ids.add(entry.value as String);
        } else {
          visit(entry.value, assetNodes);
        }
      }
    }

    visit(envelope.payload, false);
    final schemaId = envelope.payload['propertySchemaId'];
    if (schemaId is String && scope.propertyValueTypes[schemaId] == 'asset') {
      visit(envelope.payload['value'], true);
      if (envelope.payload['type'] == 'asset') {
        visit(envelope.payload['defaultValue'], true);
      }
    }
    return ids;
  }

  Future<void> _acquireLeader(
    _LiveMirror mirror, {
    bool startRunner = true,
  }) async {
    if (_closed || mirror.stopped) return;
    try {
      mirror.lease = await _repository.acquireLeader(
        mirror.record.id,
        mirror.leaderId,
      );
      mirror.lastError = null;
      if (startRunner) mirror.runner.start();
    } catch (error) {
      mirror.lease = null;
      mirror.lastError = '$error';
      mirror.runner.stop();
    }
    _scheduleRenewal(mirror);
    _notify();
  }

  Future<void> _renewLeader(_LiveMirror mirror) async {
    if (_closed || mirror.stopped) return;
    try {
      mirror.lease = await _repository.renewLeader(
        mirror.record.id,
        mirror.leaderId,
      );
      mirror.lastError = null;
      mirror.runner.start();
      _scheduleRenewal(mirror);
    } catch (error) {
      mirror.lastError = '$error';
      final transport = error is! DioException || error.response == null;
      if (transport &&
          mirror.lease != null &&
          mirror.lease!.expiresAt > DateTime.now().millisecondsSinceEpoch) {
        _scheduleRenewal(mirror);
        return;
      }
      mirror.lease = null;
      mirror.runner.stop();
      await _acquireLeader(mirror);
      return;
    }
    _notify();
  }

  void _scheduleRenewal(_LiveMirror mirror) {
    mirror.renewTimer?.cancel();
    mirror.renewTimer = Timer(
      _leaderRenewInterval,
      () => unawaited(_renewLeader(mirror)),
    );
  }

  Future<void> _closeMirror(String sharedSpaceId) async {
    final mirror = _mirrors.remove(sharedSpaceId);
    if (mirror == null) return;
    mirror.stopped = true;
    mirror.renewTimer?.cancel();
    mirror.runner.stop();
    if (mirror.lease != null) {
      try {
        await _repository.releaseLeader(sharedSpaceId, mirror.leaderId);
      } on DioException {
        // The bounded lease expires without a successful release.
      }
    }
    await mirror.target.stopRealtime();
    await mirror.targetDatabase.close();
  }

  void _notify() {
    if (!_closed && !hasListeners) return;
    if (!_closed) notifyListeners();
  }
}

class _LiveMirror {
  _LiveMirror({
    required this.record,
    required this.runner,
    required this.target,
    required this.targetDatabase,
    required this.sourceKeyring,
    required this.targetKeyring,
    required this.sourceNodeIds,
    required this.leaderId,
  });

  final SharedSpaceRecord record;
  final SharedSpaceMirrorRunner runner;
  final SyncV2Service target;
  final AppDatabase targetDatabase;
  final WorkspaceKeyring sourceKeyring;
  WorkspaceKeyring targetKeyring;
  List<String> sourceNodeIds;
  final String leaderId;
  SharedSpaceLeaderLease? lease;
  Timer? renewTimer;
  String? lastError;
  var stopped = false;
}

class _SyncMirrorSession implements SharedSpaceMirrorSession {
  const _SyncMirrorSession(this._sync);

  final SyncV2Service _sync;

  @override
  Future<SharedSpaceMirrorCatchUp> catchUp(int? afterCursor) async {
    final page = await _sync.catchUpOpenedForMirror(afterCursor ?? 0);
    return SharedSpaceMirrorCatchUp(page.envelopes, page.nextCursor);
  }

  @override
  Future<void> submit(OperationEnvelope envelope) =>
      _sync.submitOpenedEnvelopeForMirror(envelope);

  @override
  Future<void> flush() async {
    final errors = await _sync.flush();
    if (errors.isNotEmpty) throw StateError(errors.join('\n'));
  }

  @override
  VoidCallback? subscribe(VoidCallback onChange) {
    final subscription = StoreChangeBus.instance.changes.listen(
      (_) => onChange(),
    );
    return subscription.cancel;
  }
}

class _PreferenceRunnerStore implements SharedSpaceMirrorDurableStore {
  const _PreferenceRunnerStore(this._local, this._id, this._initial);

  final SharedSpaceLocalStore _local;
  final String _id;
  final SharedSpaceMirrorPersistedState _initial;

  @override
  Future<SharedSpaceMirrorPersistedState?> load() async =>
      await _local.loadRunner(_id) ?? _initial;

  @override
  Future<void> save(SharedSpaceMirrorPersistedState state) =>
      _local.saveRunner(_id, state);
}

SharedSpaceMirrorScope _scopeCopy(SharedSpaceMirrorScope scope) =>
    SharedSpaceMirrorScope.fromJson(
      jsonDecode(jsonEncode(scope.toJson())) as Map<String, dynamic>,
    );

String _placeholderId(String kind, String sourceId) {
  final bytes = sha256
      .convert(utf8.encode('notees-shared-space:$kind:$sourceId'))
      .bytes
      .sublist(0, 16);
  final hex = bytes
      .map((byte) => byte.toRadixString(16).padLeft(2, '0'))
      .join()
      .split('');
  hex[12] = '8';
  hex[16] = ['8', '9', 'a', 'b'][int.parse(hex[16], radix: 16) % 4];
  final value = hex.join();
  return '${value.substring(0, 8)}-${value.substring(8, 12)}-${value.substring(12, 16)}-${value.substring(16, 20)}-${value.substring(20)}';
}
