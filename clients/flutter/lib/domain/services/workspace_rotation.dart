import 'package:dio/dio.dart';

import '../../core/crypto/crypto_custody.dart';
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
