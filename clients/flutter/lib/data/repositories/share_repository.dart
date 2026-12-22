import 'package:dio/dio.dart';

import '../../domain/services/confidential_share.dart';

class ConfidentialShareEntry {
  const ConfidentialShareEntry({
    required this.id,
    required this.nodeId,
    required this.workspaceId,
    required this.displayName,
    required this.createdAt,
    this.grantedByEmail,
    this.grantedByDisplayName,
    this.subjectEmail,
    this.expiresAt,
    this.revokedAt,
    this.accessCount = 0,
    this.maxAccesses,
  });

  final String id;
  final String nodeId;
  final String workspaceId;
  final String displayName;
  final int createdAt;
  final String? grantedByEmail;
  final String? grantedByDisplayName;
  final String? subjectEmail;
  final int? expiresAt;
  final int? revokedAt;
  final int accessCount;
  final int? maxAccesses;

  bool get active => revokedAt == null;

  factory ConfidentialShareEntry.fromJson(Map<String, dynamic> json) =>
      ConfidentialShareEntry(
        id: json['id'] as String,
        nodeId: json['nodeId'] as String? ?? '',
        workspaceId: json['workspaceId'] as String? ?? '',
        displayName: json['displayName'] as String? ?? 'Shared page',
        createdAt: (json['createdAt'] as num).toInt(),
        grantedByEmail: json['grantedByEmail'] as String?,
        grantedByDisplayName: json['grantedByDisplayName'] as String?,
        subjectEmail: json['subjectEmail'] as String?,
        expiresAt: (json['expiresAt'] as num?)?.toInt(),
        revokedAt: (json['revokedAt'] as num?)?.toInt(),
        accessCount: (json['accessCount'] as num?)?.toInt() ?? 0,
        maxAccesses: (json['maxAccesses'] as num?)?.toInt(),
      );
}

class ConfidentialArtifact {
  const ConfidentialArtifact({
    required this.artifact,
    required this.salt,
    required this.kdf,
  });

  final String artifact;
  final String salt;
  final ConfidentialKdf kdf;
}

class UnifiedShareEntry {
  const UnifiedShareEntry({
    required this.id,
    required this.kind,
    required this.nodeId,
    required this.workspaceId,
    required this.capability,
    required this.createdAt,
    this.subjectUserId,
    this.subjectEmail,
    this.displayName,
    this.createdBy,
    this.expiresAt,
    this.revokedAt,
    this.hasArtifact = false,
    this.sealedAt,
    this.sourceRevision,
    this.replacesId,
    this.mode,
    this.keyId,
    this.accessCount = 0,
    this.maxAccesses,
  });

  final String id;
  final String kind;
  final String nodeId;
  final String workspaceId;
  final String capability;
  final String? subjectUserId;
  final String? subjectEmail;
  final String? displayName;
  final String? createdBy;
  final int createdAt;
  final int? expiresAt;
  final int? revokedAt;
  final bool hasArtifact;
  final int? sealedAt;
  final int? sourceRevision;
  final String? replacesId;
  final String? mode;
  final String? keyId;
  final int accessCount;
  final int? maxAccesses;

  bool get active => revokedAt == null;

  factory UnifiedShareEntry.fromJson(Map<String, dynamic> json) =>
      UnifiedShareEntry(
        id: json['id'] as String,
        kind: json['kind'] as String? ?? 'link',
        nodeId: json['nodeId'] as String? ?? '',
        workspaceId: json['workspaceId'] as String? ?? '',
        capability: json['capability'] as String? ?? 'read',
        subjectUserId: json['subjectUserId'] as String?,
        subjectEmail: json['subjectEmail'] as String?,
        displayName: json['displayName'] as String?,
        createdBy: json['createdBy'] as String?,
        createdAt: (json['createdAt'] as num).toInt(),
        expiresAt: (json['expiresAt'] as num?)?.toInt(),
        revokedAt: (json['revokedAt'] as num?)?.toInt(),
        hasArtifact: json['hasArtifact'] as bool? ?? false,
        sealedAt: (json['sealedAt'] as num?)?.toInt(),
        sourceRevision: (json['sourceRevision'] as num?)?.toInt(),
        replacesId: json['replacesId'] as String?,
        mode: json['mode'] as String?,
        keyId: json['keyId'] as String?,
        accessCount: (json['accessCount'] as num?)?.toInt() ?? 0,
        maxAccesses: (json['maxAccesses'] as num?)?.toInt(),
      );
}

class InboxGrantEntry {
  const InboxGrantEntry({
    required this.id,
    required this.nodeId,
    required this.workspaceId,
    required this.role,
    required this.createdBy,
    required this.createdAt,
    this.granteeUserId,
    this.granteeEmail,
    this.grantedByEmail,
    this.grantedByDisplayName,
    this.workspaceRole,
  });

  final String id;
  final String nodeId;
  final String workspaceId;
  final String role;
  final String createdBy;
  final int createdAt;
  final String? granteeUserId;
  final String? granteeEmail;
  final String? grantedByEmail;
  final String? grantedByDisplayName;
  final String? workspaceRole;

  factory InboxGrantEntry.fromJson(Map<String, dynamic> json) =>
      InboxGrantEntry(
        id: json['id'] as String,
        nodeId: json['nodeId'] as String? ?? '',
        workspaceId: json['workspaceId'] as String? ?? '',
        role: json['role'] as String? ?? 'read',
        createdBy: json['createdBy'] as String? ?? '',
        createdAt: (json['createdAt'] as num).toInt(),
        granteeUserId: json['granteeUserId'] as String?,
        granteeEmail: json['granteeEmail'] as String?,
        grantedByEmail: json['grantedByEmail'] as String?,
        grantedByDisplayName: json['grantedByDisplayName'] as String?,
        workspaceRole: json['workspaceRole'] as String?,
      );
}

class UnifiedShareInbox {
  const UnifiedShareInbox({required this.grants, required this.confidential});

  final List<InboxGrantEntry> grants;
  final List<ConfidentialShareEntry> confidential;
}

class ShareAuditEvent {
  const ShareAuditEvent({
    required this.id,
    required this.shareId,
    required this.kind,
    required this.event,
    required this.at,
    required this.outcome,
    this.actorId,
  });

  final String id;
  final String shareId;
  final String kind;
  final String event;
  final int at;
  final String outcome;
  final String? actorId;

  factory ShareAuditEvent.fromJson(Map<String, dynamic> json) =>
      ShareAuditEvent(
        id: json['id'] as String,
        shareId: json['shareId'] as String? ?? '',
        kind: json['kind'] as String? ?? 'link',
        event: json['event'] as String? ?? '',
        at: (json['at'] as num).toInt(),
        outcome: json['outcome'] as String? ?? 'ok',
        actorId: json['actorId'] as String?,
      );
}

/// Digest-only public-link metadata. Full URLs exist only in mint responses.
class Share {
  Share({
    required this.id,
    required this.nodeId,
    required this.workspaceId,
    required this.createdAt,
    this.expiresAt,
    this.revokedAt,
    this.hasArtifact = false,
    this.sealedAt,
    this.mode = 'snapshot',
    this.keyId,
    this.accessCount = 0,
    this.maxAccesses,
    this.token,
    this.urlPath,
  });

  final String id;
  final String nodeId;
  final String workspaceId;
  final int createdAt;
  final int? expiresAt;
  final int? revokedAt;
  final bool hasArtifact;
  final int? sealedAt;
  final String mode;
  final String? keyId;
  final int accessCount;
  final int? maxAccesses;
  final String? token;
  final String? urlPath;

  bool get active => revokedAt == null;

  factory Share.fromJson(Map<String, dynamic> json) => Share(
    id: json['id'] as String,
    nodeId: json['nodeId'] as String? ?? '',
    workspaceId: json['workspaceId'] as String? ?? '',
    createdAt: (json['createdAt'] as num).toInt(),
    expiresAt: (json['expiresAt'] as num?)?.toInt(),
    revokedAt: (json['revokedAt'] as num?)?.toInt(),
    hasArtifact: json['hasArtifact'] as bool? ?? false,
    sealedAt: (json['sealedAt'] as num?)?.toInt(),
    mode: json['mode'] as String? ?? 'snapshot',
    keyId: json['keyId'] as String?,
    accessCount: (json['accessCount'] as num?)?.toInt() ?? 0,
    maxAccesses: (json['maxAccesses'] as num?)?.toInt(),
    token: json['token'] as String?,
    urlPath: json['urlPath'] as String?,
  );
}

class ShareRepository {
  ShareRepository({required this.dio});

  final Dio dio;

  Future<List<Share>> fetchShares() async {
    final response = await dio.get<Map<String, dynamic>>(
      '/sharing/shares',
      queryParameters: const {'kind': 'link'},
    );
    return _parseList(response.data);
  }

  Future<List<UnifiedShareEntry>> fetchUnifiedShares() async {
    final response = await dio.get<Map<String, dynamic>>('/sharing/shares');
    final items = response.data?['shares'] as List<dynamic>? ?? const [];
    return items
        .map(
          (item) => UnifiedShareEntry.fromJson(
            Map<String, dynamic>.from(item as Map),
          ),
        )
        .toList();
  }

  Future<UnifiedShareInbox> fetchUnifiedInbox() async {
    final response = await dio.get<Map<String, dynamic>>('/sharing/inbox');
    final grants = response.data?['grants'] as List<dynamic>? ?? const [];
    final confidential =
        response.data?['confidential'] as List<dynamic>? ?? const [];
    return UnifiedShareInbox(
      grants: grants
          .map(
            (item) => InboxGrantEntry.fromJson(
              Map<String, dynamic>.from(item as Map),
            ),
          )
          .toList(),
      confidential: confidential
          .map(
            (item) => ConfidentialShareEntry.fromJson(
              Map<String, dynamic>.from(item as Map),
            ),
          )
          .toList(),
    );
  }

  Future<List<ShareAuditEvent>> fetchShareAudit({int limit = 100}) async {
    final response = await dio.get<Map<String, dynamic>>(
      '/sharing/audit',
      queryParameters: {'limit': limit},
    );
    final items = response.data?['events'] as List<dynamic>? ?? const [];
    return items
        .map(
          (item) =>
              ShareAuditEvent.fromJson(Map<String, dynamic>.from(item as Map)),
        )
        .toList();
  }

  Future<void> purgeShareArtifact(String shareId) async {
    await dio.delete<void>('/sharing/shares/$shareId/artifact');
  }

  Future<List<Share>> fetchNodeShares(String nodeId) async {
    final response = await dio.get<Map<String, dynamic>>(
      '/sharing/shares',
      queryParameters: {'kind': 'link', 'nodeId': nodeId},
    );
    return _parseList(response.data, nodeId: nodeId);
  }

  List<Share> _parseList(Map<String, dynamic>? data, {String? nodeId}) {
    final items = (data?['shares'] as List<dynamic>? ?? const []);
    return items.map((item) {
      final json = Map<String, dynamic>.from(item as Map);
      json['nodeId'] ??= nodeId;
      return Share.fromJson(json);
    }).toList();
  }

  Future<Share> createSealedSnapshot({
    required String nodeId,
    required String artifact,
    required int sourceRevision,
    required int sealedAt,
    int? expiresAt,
    int? maxAccesses,
  }) async {
    final response = await dio.post<Map<String, dynamic>>(
      '/shares',
      data: {
        'nodeId': nodeId,
        'artifact': artifact,
        'sourceRevision': sourceRevision,
        'sealedAt': sealedAt,
        'expiresAt': ?expiresAt,
        'maxAccesses': ?maxAccesses,
      },
    );
    final share = response.data?['share'];
    if (share is! Map) {
      throw StateError('Share mint returned no share');
    }
    return Share.fromJson(Map<String, dynamic>.from(share));
  }

  Future<Share> createLiveShare({
    required String nodeId,
    required String artifact,
    required String keyId,
    int? expiresAt,
    int? maxAccesses,
  }) async {
    final response = await dio.post<Map<String, dynamic>>(
      '/shares',
      data: {
        'nodeId': nodeId,
        'artifact': artifact,
        'mode': 'live',
        'keyId': keyId,
        'expiresAt': ?expiresAt,
        'maxAccesses': ?maxAccesses,
      },
    );
    final share = response.data?['share'];
    if (share is! Map) {
      throw StateError('Live share mint returned no share');
    }
    return Share.fromJson(Map<String, dynamic>.from(share));
  }

  Future<List<ConfidentialShareEntry>> fetchNodeConfidentialShares(
    String nodeId,
  ) async {
    final response = await dio.get<Map<String, dynamic>>(
      '/sharing/shares',
      queryParameters: {'kind': 'sealed', 'nodeId': nodeId},
    );
    return _parseConfidentialList(response.data);
  }

  Future<List<ConfidentialShareEntry>> fetchConfidentialInbox() async {
    final response = await dio.get<Map<String, dynamic>>(
      '/confidential-shares/inbox',
    );
    return _parseConfidentialList(response.data);
  }

  List<ConfidentialShareEntry> _parseConfidentialList(
    Map<String, dynamic>? data,
  ) {
    final items = data?['shares'] as List<dynamic>? ?? const [];
    return items
        .map(
          (item) => ConfidentialShareEntry.fromJson(
            Map<String, dynamic>.from(item as Map),
          ),
        )
        .toList();
  }

  Future<String> createConfidentialShare({
    required String nodeId,
    required String recipientEmail,
    required String displayName,
    required String artifact,
    required String salt,
    required ConfidentialKdf kdf,
    required int sourceRevision,
    required int sealedAt,
    int? expiresAt,
    int? maxAccesses,
  }) async {
    final response = await dio.post<Map<String, dynamic>>(
      '/confidential-shares',
      data: {
        'nodeId': nodeId,
        'recipientEmail': recipientEmail,
        'displayName': displayName,
        'artifact': artifact,
        'salt': salt,
        'kdf': kdf.toJson(),
        'sourceRevision': sourceRevision,
        'sealedAt': sealedAt,
        'expiresAt': ?expiresAt,
        'maxAccesses': ?maxAccesses,
      },
    );
    final share = response.data?['share'];
    if (share is! Map || share['id'] is! String) {
      throw StateError('Confidential share mint returned no share id');
    }
    return share['id'] as String;
  }

  Future<ConfidentialArtifact> fetchConfidentialArtifact(String shareId) async {
    final response = await dio.get<Map<String, dynamic>>(
      '/confidential-shares/$shareId/artifact',
    );
    final data = response.data;
    if (data == null ||
        data['artifact'] is! String ||
        data['salt'] is! String) {
      throw StateError('Confidential artifact response is incomplete');
    }
    final kdf = data['kdf'];
    if (kdf is! Map) {
      throw StateError('Confidential artifact has no KDF record');
    }
    return ConfidentialArtifact(
      artifact: data['artifact'] as String,
      salt: data['salt'] as String,
      kdf: ConfidentialKdf.fromJson(Map<String, dynamic>.from(kdf)),
    );
  }

  Future<void> revokeShare(String shareId) async {
    await dio.delete<void>('/sharing/shares/$shareId');
  }

  /// Completes a mint response with its one-time fragment key.
  String fullShareUrl(Share share, String fragmentKey) {
    final path = share.urlPath;
    if (path == null || path.isEmpty) {
      throw StateError('Share mint returned no public path');
    }
    final base = dio.options.baseUrl.replaceFirst(RegExp(r'/api/?$'), '');
    return '$base$path#$fragmentKey';
  }
}
