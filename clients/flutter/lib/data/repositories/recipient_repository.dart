import 'package:dio/dio.dart';

import '../../domain/models/relay/recipient_crypto.dart';

class WorkspaceInvitation {
  const WorkspaceInvitation({
    required this.id,
    required this.workspaceId,
    required this.email,
    required this.recipientUserId,
    required this.role,
    required this.status,
    required this.createdBy,
    required this.createdAt,
    required this.updatedAt,
    this.recipientPublicJwk,
    this.recipientFingerprint,
    this.wraps = const [],
  });

  final String id;
  final String workspaceId;
  final String email;
  final String? recipientUserId;
  final String role;
  final String status;
  final String createdBy;
  final int createdAt;
  final int updatedAt;
  final AccountAgreementPublicJwk? recipientPublicJwk;
  final String? recipientFingerprint;
  final List<RecipientWorkspaceKeyWrap> wraps;

  bool get needsHandoff => status == 'awaiting-key' || wraps.isEmpty;

  factory WorkspaceInvitation.fromJson(Map<String, dynamic> json) {
    final publicJwk = json['recipientPublicJwk'];
    final wraps = (json['wraps'] as List<dynamic>? ?? const []);
    return WorkspaceInvitation(
      id: json['id'] as String,
      workspaceId: json['workspaceId'] as String,
      email: json['email'] as String,
      recipientUserId: json['recipientUserId'] as String?,
      role: json['role'] as String,
      status: json['status'] as String,
      createdBy: json['createdBy'] as String,
      createdAt: (json['createdAt'] as num).toInt(),
      updatedAt: (json['updatedAt'] as num).toInt(),
      recipientPublicJwk: publicJwk is Map<String, dynamic>
          ? AccountAgreementPublicJwk.fromJson(publicJwk)
          : null,
      recipientFingerprint: json['recipientFingerprint'] as String?,
      wraps: [
        for (final wrap in wraps)
          RecipientWorkspaceKeyWrap.fromJson(wrap as Map<String, dynamic>),
      ],
    );
  }
}

class WorkspaceMember {
  const WorkspaceMember({
    required this.userId,
    required this.email,
    required this.role,
    this.displayName,
  });

  final String userId;
  final String email;
  final String role;
  final String? displayName;

  factory WorkspaceMember.fromJson(Map<String, dynamic> json) =>
      WorkspaceMember(
        userId: json['userId'] as String,
        email: json['email'] as String,
        role: json['role'] as String,
        displayName: json['displayName'] as String?,
      );
}

class AccountPublicIdentity {
  const AccountPublicIdentity({
    required this.userId,
    required this.publicJwk,
    required this.fingerprint,
  });

  final String userId;
  final AccountAgreementPublicJwk publicJwk;
  final String fingerprint;
}

class RecipientRepository {
  const RecipientRepository({required this.dio});

  final Dio dio;

  Future<List<WorkspaceInvitation>> incomingInvitations() async {
    final response = await dio.get<Map<String, dynamic>>('/invitations/incoming');
    return _invitationList(response.data!);
  }

  Future<List<WorkspaceInvitation>> outgoingInvitations(
    String workspaceId,
  ) async {
    final response = await dio.get<Map<String, dynamic>>(
      '/workspaces/$workspaceId/invitations',
    );
    return _invitationList(response.data!);
  }

  List<WorkspaceInvitation> _invitationList(Map<String, dynamic> body) =>
      (body['invitations'] as List<dynamic>)
          .cast<Map<String, dynamic>>()
          .map(WorkspaceInvitation.fromJson)
          .toList(growable: false);

  Future<WorkspaceInvitation> createInvitation(
    String workspaceId, {
    required String email,
    required String role,
    List<RecipientWorkspaceKeyWrap> wraps = const [],
  }) async {
    final response = await dio.post<Map<String, dynamic>>(
      '/workspaces/$workspaceId/invitations',
      data: {
        'email': email,
        'role': role,
        if (wraps.isNotEmpty)
          'wraps': [for (final wrap in wraps) wrap.toJson()],
      },
    );
    return WorkspaceInvitation.fromJson(
      response.data!['invitation'] as Map<String, dynamic>,
    );
  }

  Future<WorkspaceInvitation> handoffInvitation(
    String workspaceId,
    String invitationId,
    List<RecipientWorkspaceKeyWrap> wraps,
  ) async {
    final response = await dio.patch<Map<String, dynamic>>(
      '/workspaces/$workspaceId/invitations/$invitationId',
      data: {
        'wraps': [for (final wrap in wraps) wrap.toJson()],
      },
    );
    return WorkspaceInvitation.fromJson(
      response.data!['invitation'] as Map<String, dynamic>,
    );
  }

  Future<WorkspaceInvitation> acceptInvitation(String invitationId) async {
    final response = await dio.post<Map<String, dynamic>>(
      '/invitations/$invitationId/accept',
      data: const <String, dynamic>{},
    );
    return WorkspaceInvitation.fromJson(
      response.data!['invitation'] as Map<String, dynamic>,
    );
  }

  Future<List<WorkspaceMember>> members(String workspaceId) async {
    final response = await dio.get<Map<String, dynamic>>(
      '/workspaces/$workspaceId/members',
    );
    return (response.data!['members'] as List<dynamic>)
        .cast<Map<String, dynamic>>()
        .map(WorkspaceMember.fromJson)
        .toList(growable: false);
  }

  Future<AccountPublicIdentity> userPublicIdentity(String userId) async {
    final response = await dio.get<Map<String, dynamic>>('/users/$userId/key');
    final body = response.data!;
    return AccountPublicIdentity(
      userId: body['userId'] as String,
      publicJwk: AccountAgreementPublicJwk.fromJson(
        body['publicJwk'] as Map<String, dynamic>,
      ),
      fingerprint: body['fingerprint'] as String,
    );
  }

  Future<int> rotateEpoch(
    String workspaceId, {
    required int expectedEpoch,
    required int newEpoch,
    required List<RecipientWorkspaceKeyWrap> wraps,
    required List<String> removeUserIds,
  }) async {
    final response = await dio.post<Map<String, dynamic>>(
      '/workspaces/$workspaceId/key-epochs',
      data: {
        'expectedEpoch': expectedEpoch,
        'newEpoch': newEpoch,
        'wraps': [for (final wrap in wraps) wrap.toJson()],
        'removeUserIds': removeUserIds,
      },
    );
    return (response.data!['currentEpoch'] as num).toInt();
  }
}
