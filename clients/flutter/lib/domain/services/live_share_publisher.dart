import 'dart:convert';

import 'package:cryptography/cryptography.dart';

import '../../core/crypto/crypto_custody.dart';
import '../../core/utils/ast_stringifier.dart';
import '../../data/models/node.dart';
import '../../data/repositories/node_repository.dart';
import '../../data/repositories/relay_client.dart';
import '../../data/repositories/share_repository.dart';
import '../models/relay/payload_crypto.dart';
import 'keyring_crypto.dart';
import 'share_publisher.dart';
import 'sync_v2_service.dart';

class LiveSharePublication {
  const LiveSharePublication({required this.share, required this.url});

  final Share share;
  final String url;
}

class _SubtreeMaterial {
  const _SubtreeMaterial(this.keyId, this.bytes);

  final String keyId;
  final List<int> bytes;
}

Future<LiveSharePublication> publishLiveShare({
  required SyncV2Service sync,
  required NodeRepository repository,
  required String nodeUuid,
  int? expiresAt,
  int? maxAccesses,
}) async {
  final master = currentMasterKey();
  if (master == null) {
    throw StateError(
      'Live shares need the account master key — sign in with your email and password.',
    );
  }
  final workspaceId = await sync.getWorkspaceId();
  if (workspaceId == null) {
    throw StateError('Open a workspace before publishing');
  }
  final keyring = sync.keyringCrypto?.keyring;
  if (keyring == null) {
    throw StateError('Live shares need a readable workspace keyring');
  }
  final relay = RelayClient(dio: repository.dio);
  final privateSeed = await ensureAccountPrivateSeed(relay, master);
  final material = await _ensureSubtreeKey(
    relay: relay,
    keyring: keyring,
    privateSeed: privateSeed,
    workspaceId: workspaceId,
    rootNodeId: nodeUuid,
  );
  final writeToken = await deriveSubtreeWriteToken(material.bytes);
  sync.keyringCrypto = KeyringCrypto(
    WorkspaceKeyring(
      activeEpoch: keyring.activeEpoch,
      epochKeys: keyring.epochKeys,
      subtreeKeys: {
        ...keyring.subtreeKeys,
        material.keyId: SecretKey(material.bytes),
      },
      writeCapabilities: {
        ...keyring.writeCapabilities,
        material.keyId: b64uEncode(writeToken),
      },
      paddingBucket: keyring.paddingBucket,
    ),
  );
  await sync.emitLocal(
    opType: 'workspace.capability.set',
    payload: {'keyId': material.keyId, 'rootNodeId': nodeUuid, 'role': 'edit'},
    affectedNodeIds: const [],
  );
  await sync.flush();

  final content = await repository.fetchPageContent(nodeUuid);
  final root = content.node;
  if (root.isDeleted || root.isArchived || root.isClass) {
    throw StateError('Share root must be an active page or block');
  }
  final bundle = jsonEncode({
    'v': 1,
    'rootNodeId': nodeUuid,
    'html': renderShareSnapshotHtml(root),
    'nodes': _liveBundleNodes(root),
  });
  final artifact = b64uEncode(
    await encryptBytes(SecretKey(material.bytes), utf8.encode(bundle)),
  );
  final shareRepository = ShareRepository(dio: repository.dio);
  final share = await shareRepository.createLiveShare(
    nodeId: nodeUuid,
    artifact: artifact,
    keyId: material.keyId,
    expiresAt: expiresAt,
    maxAccesses: maxAccesses,
  );
  return LiveSharePublication(
    share: share,
    url: shareRepository.fullShareUrl(share, b64uEncode(material.bytes)),
  );
}

Future<_SubtreeMaterial> _ensureSubtreeKey({
  required RelayClient relay,
  required WorkspaceKeyring keyring,
  required List<int> privateSeed,
  required String workspaceId,
  required String rootNodeId,
}) async {
  final existing = await relay.listSubtreeKeys(workspaceId);
  for (final row in existing) {
    if (row['rootNodeId'] != rootNodeId) continue;
    final keyId = row['keyId'] as String;
    final cached = keyring.subtreeKeys[keyId];
    final bytes = cached != null
        ? await cached.extractBytes()
        : await openSealedKey(privateSeed, row['wrappedKey'] as String);
    return _SubtreeMaterial(keyId, bytes);
  }

  final bytes = generateSubtreeKeyBytes();
  final keyId = await subtreeKeyIdOf(bytes);
  final writeToken = await deriveSubtreeWriteToken(bytes);
  final writeHash = await writeCapabilityHashOf(writeToken);
  final response = await relay.listWorkspaceMembers(workspaceId);
  final members = response['members'] as List? ?? const [];
  if (members.isEmpty) {
    throw StateError('Live shares need at least one workspace member');
  }
  final wraps = <Map<String, dynamic>>[];
  for (final rawMember in members) {
    final member = Map<String, dynamic>.from(rawMember as Map);
    final publicKey = member['keyPublic'] as String?;
    if (publicKey == null || publicKey.isEmpty) {
      throw StateError(
        '${member['email'] ?? member['userId']} has no account keypair yet — cannot seal the subtree key',
      );
    }
    wraps.add({
      'userId': member['userId'],
      'wrappedKey': await sealKeyForPublicKey(b64uDecode(publicKey), bytes),
      'role': 'edit',
      'writeTokenHash': writeHash,
    });
  }
  await relay.putSubtreeKey(
    workspaceId: workspaceId,
    keyId: keyId,
    rootNodeId: rootNodeId,
    wraps: wraps,
  );
  return _SubtreeMaterial(keyId, bytes);
}

List<Map<String, dynamic>> _liveBundleNodes(Node root) {
  final output = <Map<String, dynamic>>[];
  final visited = <String>{};
  void walk(Node node, String position) {
    if (!visited.add(node.uuid)) return;
    output.add({
      'id': node.uuid,
      'parentId': node.parentUuid,
      'contentAst': contentTokensFromSource(node.name),
      'isEmbedded': node.isEmbedded ?? false,
      'isClass': node.isClass,
      'isActive': !node.isDeleted && !node.isArchived,
      'listStyle': node.listStyle,
      'position': position,
    });
    final children = [...node.children]
      ..sort((a, b) => a.sequence.compareTo(b.sequence));
    for (var index = 0; index < children.length; index++) {
      walk(children[index], index.toString().padLeft(6, '0'));
    }
  }

  walk(root, '000000');
  return output;
}
