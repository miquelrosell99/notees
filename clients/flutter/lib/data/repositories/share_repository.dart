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

  Future<ConfidentialArtifact> fetchConfidentialArtifact(
    String shareId,
  ) async {
    final response = await dio.get<Map<String, dynamic>>(
      '/confidential-shares/$shareId/artifact',
    );
    final data = response.data;
    if (data == null || data['artifact'] is! String || data['salt'] is! String) {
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
