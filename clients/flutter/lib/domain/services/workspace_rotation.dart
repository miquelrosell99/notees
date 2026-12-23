import 'package:dio/dio.dart';

import '../../core/crypto/crypto_custody.dart';
import '../../data/repositories/relay_client.dart';
import 'keyring_crypto.dart';
import 'sync_v2_service.dart';

Future<KeyringCrypto> adoptWorkspaceRotation({
  required Dio dio,
  required String workspaceId,
  required int newEpoch,
  required String reason,
  SyncV2Service? syncService,
}) async {
  final fresh = await resolveWorkspaceKeyring(dio, workspaceId);
  if (fresh == null || fresh.activeEpoch != newEpoch) {
    throw StateError('workspace keyring missing right after rotation');
  }
  if (syncService != null &&
      await syncService.getWorkspaceId() == workspaceId) {
    syncService.keyringCrypto = fresh;
    await syncService.emitLocal(
      opType: 'workspace.key.rotate',
      payload: {'newEpoch': newEpoch, 'reason': reason},
      affectedNodeIds: const [],
    );
    await syncService.flush();
  }
  return fresh;
}

Future<Map<String, dynamic>> retireWorkspaceOldKeys({
  required Dio dio,
  required String workspaceId,
  SyncV2Service? syncService,
}) async {
  final relay = RelayClient(dio: dio);
  await syncService?.syncCycle();
  final snapshot = await relay.latestSnapshot(workspaceId);
  if (!snapshot.hasSnapshot || snapshot.upToSeq == null || snapshot.upToSeq == 0) {
    throw StateError(
      'No sealed checkpoint covers this workspace yet — wait for the snapshot upload to finish.',
    );
  }
  final members = await relay.listWorkspaceMembers(workspaceId);
  final activeEpoch = (members['activeEpoch'] as num).toInt();
  if (snapshot.keyEpoch != activeEpoch) {
    throw StateError(
      'The latest checkpoint is still sealed under epoch ${snapshot.keyEpoch}, not epoch $activeEpoch. Let this device finish verifying the log so a fresh checkpoint uploads first.',
    );
  }
  return relay.pruneWorkspaceLog(workspaceId);
}
