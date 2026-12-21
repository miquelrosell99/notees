import 'package:dio/dio.dart';

class SharedSpaceRecord {
  const SharedSpaceRecord({
    required this.id,
    required this.sourceWorkspaceId,
    required this.rootNodeId,
    required this.sharedWorkspaceId,
    required this.ownerUserId,
    required this.createdAt,
    this.revokedAt,
  });

  final String id;
  final String sourceWorkspaceId;
  final String rootNodeId;
  final String sharedWorkspaceId;
  final String ownerUserId;
  final int createdAt;
  final int? revokedAt;

  factory SharedSpaceRecord.fromJson(Map<String, dynamic> json) =>
      SharedSpaceRecord(
        id: json['id'] as String,
        sourceWorkspaceId: json['sourceWorkspaceId'] as String,
        rootNodeId: json['rootNodeId'] as String,
        sharedWorkspaceId: json['sharedWorkspaceId'] as String,
        ownerUserId: json['ownerUserId'] as String,
        createdAt: (json['createdAt'] as num).toInt(),
        revokedAt: (json['revokedAt'] as num?)?.toInt(),
      );
}

class SharedSpaceLeaderLease {
  const SharedSpaceLeaderLease({
    required this.leaderId,
    required this.acquiredAt,
    required this.expiresAt,
  });

  final String leaderId;
  final int acquiredAt;
  final int expiresAt;

  factory SharedSpaceLeaderLease.fromJson(Map<String, dynamic> json) =>
      SharedSpaceLeaderLease(
        leaderId: json['leaderId'] as String,
        acquiredAt: (json['acquiredAt'] as num).toInt(),
        expiresAt: (json['expiresAt'] as num).toInt(),
      );
}

class SharedSpaceRepository {
  SharedSpaceRepository({required this.dio});

  final Dio dio;

  Future<List<SharedSpaceRecord>> list(String sourceWorkspaceId) async {
    final response = await dio.get<Map<String, dynamic>>(
      '/shared-spaces',
      queryParameters: {'sourceWorkspaceId': sourceWorkspaceId},
    );
    return [
      for (final row in response.data?['sharedSpaces'] as List? ?? const [])
        SharedSpaceRecord.fromJson(Map<String, dynamic>.from(row as Map)),
    ];
  }

  Future<SharedSpaceRecord> create({
    required String sourceWorkspaceId,
    required String rootNodeId,
    required String sharedWorkspaceId,
  }) async {
    final response = await dio.post<Map<String, dynamic>>(
      '/shared-spaces',
      data: {
        'sourceWorkspaceId': sourceWorkspaceId,
        'rootNodeId': rootNodeId,
        'sharedWorkspaceId': sharedWorkspaceId,
      },
    );
    return SharedSpaceRecord.fromJson(
      response.data!['sharedSpace'] as Map<String, dynamic>,
    );
  }

  Future<SharedSpaceRecord> revoke(String sharedSpaceId) async {
    final response = await dio.delete<Map<String, dynamic>>(
      '/shared-spaces/$sharedSpaceId',
    );
    return SharedSpaceRecord.fromJson(
      response.data!['sharedSpace'] as Map<String, dynamic>,
    );
  }

  Future<SharedSpaceLeaderLease> acquireLeader(
    String sharedSpaceId,
    String leaderId,
  ) => _leader(sharedSpaceId, 'acquire', leaderId);

  Future<SharedSpaceLeaderLease> renewLeader(
    String sharedSpaceId,
    String leaderId,
  ) => _leader(sharedSpaceId, 'renew', leaderId);

  Future<SharedSpaceLeaderLease> _leader(
    String sharedSpaceId,
    String action,
    String leaderId,
  ) async {
    final response = await dio.post<Map<String, dynamic>>(
      '/shared-spaces/$sharedSpaceId/leader/$action',
      data: {'leaderId': leaderId},
    );
    return SharedSpaceLeaderLease.fromJson(
      response.data!['lease'] as Map<String, dynamic>,
    );
  }

  Future<void> releaseLeader(String sharedSpaceId, String leaderId) async {
    await dio.delete<void>(
      '/shared-spaces/$sharedSpaceId/leader',
      data: {'leaderId': leaderId},
    );
  }
}
