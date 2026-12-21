import 'dart:convert';

import 'package:sqflite_sqlcipher/sqflite.dart';

import '../../domain/services/shared_space_runner.dart';
import '../local/app_database.dart';
import 'shared_space_asset_copier.dart';
import 'shared_space_projection_repository.dart';

class SharedSpaceCreationRecord {
  const SharedSpaceCreationRecord({
    required this.projection,
    required this.scope,
    required this.sourceCursor,
    required this.projectedAt,
    required this.targetWorkspaceId,
    required this.targetCreated,
    required this.wrappedKey,
    required this.ownerUserId,
    required this.mode,
    required this.assetUploads,
  });

  final SharedSpaceAuthoredProjection projection;
  final SharedSpaceMirrorScope scope;
  final int sourceCursor;
  final int projectedAt;
  final String targetWorkspaceId;
  final bool targetCreated;
  final String wrappedKey;
  final String ownerUserId;
  final String mode;
  final Map<String, SharedSpaceCopiedAsset> assetUploads;

  SharedSpaceCreationRecord copyWith({
    SharedSpaceMirrorScope? scope,
    bool? targetCreated,
    Map<String, SharedSpaceCopiedAsset>? assetUploads,
  }) => SharedSpaceCreationRecord(
    projection: projection,
    scope: scope ?? this.scope,
    sourceCursor: sourceCursor,
    projectedAt: projectedAt,
    targetWorkspaceId: targetWorkspaceId,
    targetCreated: targetCreated ?? this.targetCreated,
    wrappedKey: wrappedKey,
    ownerUserId: ownerUserId,
    mode: mode,
    assetUploads: assetUploads ?? this.assetUploads,
  );

  Map<String, dynamic> toJson() => {
    'projection': projection.toJson(),
    'scope': scope.toJson(),
    'sourceCursor': sourceCursor,
    'projectedAt': projectedAt,
    'targetWorkspaceId': targetWorkspaceId,
    'targetCreated': targetCreated,
    'wrappedKey': wrappedKey,
    'ownerUserId': ownerUserId,
    'mode': mode,
    'assetUploads': {
      for (final entry in assetUploads.entries) entry.key: entry.value.toJson(),
    },
  };

  factory SharedSpaceCreationRecord.fromJson(Map<String, dynamic> json) =>
      SharedSpaceCreationRecord(
        projection: SharedSpaceAuthoredProjection.fromJson(
          Map<String, dynamic>.from(json['projection'] as Map),
        ),
        scope: SharedSpaceMirrorScope.fromJson(
          Map<String, dynamic>.from(json['scope'] as Map),
        ),
        sourceCursor: (json['sourceCursor'] as num).toInt(),
        projectedAt: (json['projectedAt'] as num).toInt(),
        targetWorkspaceId: json['targetWorkspaceId'] as String,
        targetCreated: json['targetCreated'] as bool? ?? false,
        wrappedKey: json['wrappedKey'] as String,
        ownerUserId: json['ownerUserId'] as String,
        mode: json['mode'] as String? ?? 'read',
        assetUploads: {
          for (final entry in (json['assetUploads'] as Map? ?? {}).entries)
            '${entry.key}': SharedSpaceCopiedAsset.fromJson(
              Map<String, dynamic>.from(entry.value as Map),
            ),
        },
      );
}

class SharedSpaceLocalStore {
  SharedSpaceLocalStore(this._database, this._sourceWorkspaceId);

  final AppDatabase _database;
  final String _sourceWorkspaceId;

  String _runnerKey(String sharedSpaceId) =>
      'shared-space-mirror.$_sourceWorkspaceId.$sharedSpaceId';

  String _creationKey(String rootNodeId) =>
      'shared-space-creation.$_sourceWorkspaceId.$rootNodeId';

  Future<String?> _read(String key) async {
    final db = await _database.database;
    final rows = await db.query(
      'sync_state',
      columns: ['value'],
      where: 'key = ?',
      whereArgs: [key],
      limit: 1,
    );
    return rows.isEmpty ? null : rows.first['value'] as String;
  }

  Future<void> _write(String key, String value) async {
    final db = await _database.database;
    await db.insert('sync_state', {
      'key': key,
      'value': value,
    }, conflictAlgorithm: ConflictAlgorithm.replace);
  }

  Future<SharedSpaceMirrorPersistedState?> loadRunner(
    String sharedSpaceId,
  ) async {
    final stored = await _read(_runnerKey(sharedSpaceId));
    if (stored == null) return null;
    return SharedSpaceMirrorPersistedState.fromJson(
      jsonDecode(stored) as Map<String, dynamic>,
    );
  }

  Future<void> saveRunner(
    String sharedSpaceId,
    SharedSpaceMirrorPersistedState state,
  ) => _write(_runnerKey(sharedSpaceId), jsonEncode(state.toJson()));

  Future<SharedSpaceCreationRecord?> loadCreation(String rootNodeId) async {
    final stored = await _read(_creationKey(rootNodeId));
    if (stored == null) return null;
    return SharedSpaceCreationRecord.fromJson(
      jsonDecode(stored) as Map<String, dynamic>,
    );
  }

  Future<void> saveCreation(
    String rootNodeId,
    SharedSpaceCreationRecord record,
  ) => _write(_creationKey(rootNodeId), jsonEncode(record.toJson()));

  Future<void> deleteCreation(String rootNodeId) async {
    final db = await _database.database;
    await db.delete(
      'sync_state',
      where: 'key = ?',
      whereArgs: [_creationKey(rootNodeId)],
    );
  }
}
