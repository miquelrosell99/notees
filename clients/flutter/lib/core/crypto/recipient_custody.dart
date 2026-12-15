import 'dart:async';

import 'package:cryptography/cryptography.dart';
import 'package:dio/dio.dart';

import '../../data/repositories/recipient_repository.dart';
import '../../domain/models/relay/payload_crypto.dart';
import '../../domain/models/relay/recipient_crypto.dart' as recipient_crypto;
import '../../domain/services/crypto_provider.dart';
import '../utils/uuid7.dart';

export '../../domain/services/crypto_provider.dart'
    show WorkspaceKeyring, RefreshingKeyringCryptoProvider;

class AccountIdentityHandle {
  const AccountIdentityHandle({
    required this.userId,
    required this.publicJwk,
    required this.fingerprint,
    required this.privateKey,
  });

  final String userId;
  final recipient_crypto.AccountAgreementPublicJwk publicJwk;
  final String fingerprint;
  final recipient_crypto.AccountAgreementPrivateKey privateKey;
}

class WorkspaceRecipientKeyError implements Exception {
  const WorkspaceRecipientKeyError(this.message);

  final String message;

  @override
  String toString() => message;
}

class WorkspaceHandoffRequiredError implements Exception {
  const WorkspaceHandoffRequiredError(this.workspaceId);

  final String workspaceId;

  @override
  String toString() =>
      'This workspace invitation is waiting for the owner to hand off your encryption key.';
}

class WorkspaceCreationBundle {
  const WorkspaceCreationBundle({
    required this.workspaceId,
    required this.recipientWrap,
    required this.keyring,
  });

  final String workspaceId;
  final recipient_crypto.RecipientWorkspaceKeyWrap recipientWrap;
  final WorkspaceKeyring keyring;
}

AccountIdentityHandle? _identity;
SecretKey? _identityMaster;
String? _identityUserId;
Future<AccountIdentityHandle>? _identityFlight;
final _workspaceKeyrings = <String, WorkspaceKeyring>{};
final _workspaceKeyringFlights = <String, Future<WorkspaceKeyring>>{};
String? _activeWorkspaceId;

void noteRecipientActiveWorkspace(String workspaceId) {
  _activeWorkspaceId = workspaceId;
}

String? get activeRecipientWorkspaceId => _activeWorkspaceId;

WorkspaceKeyring? get activeWorkspaceKeyring {
  final id = _activeWorkspaceId;
  return id == null ? null : _workspaceKeyrings[id];
}

SecretKey? get activeRecipientWorkspaceKey =>
    activeWorkspaceKeyring?.keys[activeWorkspaceKeyring!.currentEpoch];

WorkspaceKeyring? cachedWorkspaceKeyring(String workspaceId) =>
    _workspaceKeyrings[workspaceId];

void installWorkspaceKeyring(String workspaceId, WorkspaceKeyring keyring) {
  _assertKeyring(keyring);
  _workspaceKeyrings[workspaceId] = keyring;
}

void clearRecipientCustody() {
  _identity = null;
  _identityMaster = null;
  _identityUserId = null;
  _identityFlight = null;
  _workspaceKeyrings.clear();
  _workspaceKeyringFlights.clear();
  _activeWorkspaceId = null;
}

void _assertEpoch(int keyEpoch) {
  if (keyEpoch < 0 || keyEpoch > 9007199254740991) {
    throw WorkspaceRecipientKeyError('Invalid workspace key epoch: $keyEpoch');
  }
}

void _assertKeyring(WorkspaceKeyring keyring) {
  _assertEpoch(keyring.currentEpoch);
  if (keyring.keys.isEmpty || !keyring.keys.containsKey(keyring.currentEpoch)) {
    throw WorkspaceRecipientKeyError(
      'Workspace key custody is missing the current epoch ${keyring.currentEpoch}.',
    );
  }
  for (final entry in keyring.keys.entries) {
    _assertEpoch(entry.key);
  }
}

Future<String> _userId(Dio dio) async {
  final response = await dio.get<Map<String, dynamic>>('/auth/me');
  final body = response.data!;
  final direct = body['id'];
  final nested = body['user'];
  final id = direct is String
      ? direct
      : nested is Map<String, dynamic>
          ? nested['id']
          : null;
  if (id is! String || id.isEmpty) {
    throw const WorkspaceRecipientKeyError(
      'The account identity response did not identify the authenticated user.',
    );
  }
  return id;
}

Future<AccountIdentityHandle> ensureAccountIdentity(
  SecretKey masterKey,
  Dio dio, {
  String? userId,
}) async {
  final resolvedUserId = userId ?? await _userId(dio);
  if (identical(_identityMaster, masterKey) &&
      _identityUserId == resolvedUserId &&
      _identity != null) {
    return _identity!;
  }
  final shared = _identityFlight;
  if (identical(_identityMaster, masterKey) &&
      _identityUserId == resolvedUserId &&
      shared != null) {
    return shared;
  }
  _identityMaster = masterKey;
  _identityUserId = resolvedUserId;
  final flight = _ensureAccountIdentityFlight(
    masterKey,
    dio,
    resolvedUserId,
  );
  _identityFlight = flight;
  try {
    return await flight;
  } finally {
    if (identical(_identityFlight, flight)) _identityFlight = null;
  }
}

Future<AccountIdentityHandle> _ensureAccountIdentityFlight(
  SecretKey masterKey,
  Dio dio,
  String userId,
) async {
  Map<String, dynamic>? body;
  try {
    final response = await dio.get<Map<String, dynamic>>('/auth/keys');
    body = response.data;
  } on DioException catch (error) {
    if (error.response?.statusCode != 404) rethrow;
  }

  late final recipient_crypto.AccountAgreementPublicJwk publicJwk;
  late final recipient_crypto.AccountAgreementPrivateKey privateKey;
  if (body == null) {
    final pair = recipient_crypto.generateAccountAgreementKeyPair();
    publicJwk = recipient_crypto.exportAccountAgreementPublicKey(pair.publicKey);
    privateKey = pair.privateKey;
    final fingerprint = await recipient_crypto.accountAgreementPublicKeyFingerprint(
      publicJwk,
    );
    await dio.post<Map<String, dynamic>>(
      '/auth/keys',
      data: {
        'publicJwk': publicJwk.toJson(),
        'wrappedPrivateJwk':
            await recipient_crypto.wrapAccountAgreementPrivateKey(
          masterKey,
          privateKey,
        ),
        'fingerprint': fingerprint,
      },
    );
  } else {
    publicJwk = recipient_crypto.AccountAgreementPublicJwk.fromJson(
      body['publicJwk'] as Map<String, dynamic>,
    );
    final fingerprint = await recipient_crypto.accountAgreementPublicKeyFingerprint(
      publicJwk,
    );
    if (fingerprint != body['fingerprint']) {
      throw const WorkspaceRecipientKeyError(
        'The account encryption key fingerprint does not match its public key.',
      );
    }
    try {
      privateKey = await recipient_crypto.unwrapAccountAgreementPrivateKey(
        masterKey,
        body['wrappedPrivateJwk'] as String,
      );
    } catch (_) {
      throw const WorkspaceRecipientKeyError(
        'The account identity private key does not open under this account master key.',
      );
    }
  }
  final fingerprint = await recipient_crypto.accountAgreementPublicKeyFingerprint(
    publicJwk,
  );
  final handle = AccountIdentityHandle(
    userId: userId,
    publicJwk: publicJwk,
    fingerprint: fingerprint,
    privateKey: privateKey,
  );
  _identity = handle;
  return handle;
}

Future<WorkspaceKeyring> ensureWorkspaceKeyring(
  SecretKey masterKey,
  Dio dio,
  String workspaceId, {
  bool refresh = false,
  String? userId,
}) async {
  final cached = _workspaceKeyrings[workspaceId];
  if (!refresh && cached != null) return cached;
  final shared = _workspaceKeyringFlights[workspaceId];
  if (shared != null) return shared;
  final flight = _workspaceKeyringFlight(
    masterKey,
    dio,
    workspaceId,
    userId: userId,
  );
  _workspaceKeyringFlights[workspaceId] = flight;
  try {
    return await flight;
  } finally {
    if (identical(_workspaceKeyringFlights[workspaceId], flight)) {
      _workspaceKeyringFlights.remove(workspaceId);
    }
  }
}

Future<WorkspaceKeyring> _workspaceKeyringFlight(
  SecretKey masterKey,
  Dio dio,
  String workspaceId, {
  String? userId,
}) async {
  Map<String, dynamic> page;
  try {
    final response = await dio.get<Map<String, dynamic>>(
      '/workspaces/$workspaceId/keys',
    );
    page = response.data!;
  } on DioException catch (error) {
    if (error.response?.statusCode != 404) {
      if (error.response?.statusCode == 401 ||
          error.response?.statusCode == 403) {
        throw const WorkspaceRecipientKeyError(
          "The relay refused this account's workspace key custody.",
        );
      }
      rethrow;
    }
    final legacy = await _legacySingletonKeyring(
      masterKey,
      dio,
      workspaceId,
    );
    _workspaceKeyrings[workspaceId] = legacy;
    return legacy;
  }

  final currentEpoch = (page['currentEpoch'] as num).toInt();
  _assertEpoch(currentEpoch);
  final rawWraps = (page['wraps'] as List<dynamic>? ?? const [])
      .cast<Map<String, dynamic>>();
  final legacyBody = page['legacyWrappedKey'];
  final legacyWrappedKey = legacyBody is Map<String, dynamic>
      ? legacyBody['wrappedKey'] as String?
      : null;
  if (rawWraps.isEmpty && legacyWrappedKey != null) {
    final key = await _unwrapLegacy(masterKey, legacyWrappedKey);
    final keyring = WorkspaceKeyring(keys: {0: key}, currentEpoch: 0);
    _workspaceKeyrings[workspaceId] = keyring;
    return keyring;
  }

  final identity = await ensureAccountIdentity(masterKey, dio, userId: userId);
  final keys = <int, SecretKey>{};
  for (final candidate in rawWraps) {
    final nested = candidate['wrap'];
    final wrap = recipient_crypto.RecipientWorkspaceKeyWrap.fromJson(
      nested is Map<String, dynamic> ? nested : candidate,
    );
    if (wrap.recipientId != identity.userId) continue;
    if (keys.containsKey(wrap.keyEpoch)) {
      throw WorkspaceRecipientKeyError(
        'Duplicate workspace key epoch ${wrap.keyEpoch}.',
      );
    }
    try {
      keys[wrap.keyEpoch] = await recipient_crypto.openWorkspaceKeyForRecipient(
        identity.privateKey,
        wrap,
        recipient_crypto.RecipientKeyContext(
          workspaceId: workspaceId,
          recipientId: identity.userId,
          keyEpoch: wrap.keyEpoch,
        ),
      );
    } catch (_) {
      throw WorkspaceRecipientKeyError(
        'The workspace key for epoch ${wrap.keyEpoch} was not wrapped for this account identity.',
      );
    }
  }
  if (rawWraps.isNotEmpty && keys.isEmpty) {
    throw const WorkspaceRecipientKeyError(
      'The workspace key wraps belong to a different recipient.',
    );
  }
  if (legacyWrappedKey != null && !keys.containsKey(0)) {
    keys[0] = await _unwrapLegacy(masterKey, legacyWrappedKey);
  }
  if (keys.isEmpty) throw WorkspaceHandoffRequiredError(workspaceId);
  final keyring = WorkspaceKeyring(keys: keys, currentEpoch: currentEpoch);
  _assertKeyring(keyring);
  _workspaceKeyrings[workspaceId] = keyring;
  return keyring;
}

Future<SecretKey> _unwrapLegacy(SecretKey masterKey, String wrapped) async {
  try {
    return await unwrapWorkspaceKey(masterKey, wrapped);
  } catch (_) {
    throw const WorkspaceRecipientKeyError(
      'The legacy workspace key does not open under this account master key.',
    );
  }
}

Future<WorkspaceKeyring> _legacySingletonKeyring(
  SecretKey masterKey,
  Dio dio,
  String workspaceId,
) async {
  final existing = await _fetchLegacyWrappedKey(dio, workspaceId);
  if (existing != null) {
    return WorkspaceKeyring(
      keys: {0: await _unwrapLegacy(masterKey, existing)},
      currentEpoch: 0,
    );
  }
  throw WorkspaceHandoffRequiredError(workspaceId);
}

Future<String?> _fetchLegacyWrappedKey(Dio dio, String workspaceId) async {
  try {
    final response = await dio.get<Map<String, dynamic>>(
      '/workspaces/$workspaceId/key',
    );
    return response.data?['wrappedKey'] as String?;
  } on DioException catch (error) {
    if (error.response?.statusCode == 404) return null;
    rethrow;
  }
}

Future<WorkspaceCreationBundle> createWorkspaceRecipientBundle(
  SecretKey masterKey,
  Dio dio, {
  String? userId,
}) async {
  final identity = await ensureAccountIdentity(masterKey, dio, userId: userId);
  final workspaceId = Uuid7.generate();
  final workspaceKey = generateWorkspaceKey();
  final wrap = await recipient_crypto.wrapWorkspaceKeyForRecipient(
    identity.privateKey.publicKey,
    workspaceKey,
    recipient_crypto.RecipientKeyContext(
      workspaceId: workspaceId,
      recipientId: identity.userId,
      keyEpoch: 0,
    ),
  );
  return WorkspaceCreationBundle(
    workspaceId: workspaceId,
    recipientWrap: wrap,
    keyring: WorkspaceKeyring(keys: {0: workspaceKey}, currentEpoch: 0),
  );
}

Future<recipient_crypto.RecipientWorkspaceKeyWrap> wrapWorkspaceKeyForUser(
  Dio dio,
  String workspaceId,
  SecretKey workspaceKey,
  int keyEpoch,
  String recipientUserId,
) async {
  final repository = RecipientRepository(dio: dio);
  final public = await repository.userPublicIdentity(recipientUserId);
  final expected = await recipient_crypto.accountAgreementPublicKeyFingerprint(
    public.publicJwk,
  );
  if (expected != public.fingerprint) {
    throw const WorkspaceRecipientKeyError(
      'The recipient public key does not match its fingerprint.',
    );
  }
  return recipient_crypto.wrapWorkspaceKeyForRecipient(
    recipient_crypto.importAccountAgreementPublicKey(public.publicJwk),
    workspaceKey,
    recipient_crypto.RecipientKeyContext(
      workspaceId: workspaceId,
      recipientId: recipientUserId,
      keyEpoch: keyEpoch,
    ),
  );
}

Future<List<recipient_crypto.RecipientWorkspaceKeyWrap>>
    wrapWorkspaceKeyringForUser(
  Dio dio,
  String workspaceId,
  WorkspaceKeyring keyring,
  String recipientUserId,
) async {
  _assertKeyring(keyring);
  final epochs = keyring.keys.keys.toList()..sort();
  return [
    for (final keyEpoch in epochs)
      await wrapWorkspaceKeyForUser(
        dio,
        workspaceId,
        keyring.keys[keyEpoch]!,
        keyEpoch,
        recipientUserId,
      ),
  ];
}

Future<WorkspaceInvitation> acceptWorkspaceInvitation(
  SecretKey masterKey,
  Dio dio,
  WorkspaceInvitation invitation,
) async {
  final identity = await ensureAccountIdentity(masterKey, dio);
  final recipientId = invitation.recipientUserId;
  if (invitation.needsHandoff || recipientId == null) {
    throw WorkspaceHandoffRequiredError(invitation.workspaceId);
  }
  if (recipientId != identity.userId) {
    throw const WorkspaceRecipientKeyError(
      'This invitation belongs to a different recipient.',
    );
  }
  final seenEpochs = <int>{};
  for (final wrap in invitation.wraps) {
    if (!seenEpochs.add(wrap.keyEpoch)) {
      throw WorkspaceRecipientKeyError(
        'Invitation wraps repeat epoch ${wrap.keyEpoch}.',
      );
    }
    await recipient_crypto.openWorkspaceKeyForRecipient(
      identity.privateKey,
      wrap,
      recipient_crypto.RecipientKeyContext(
        workspaceId: invitation.workspaceId,
        recipientId: identity.userId,
        keyEpoch: wrap.keyEpoch,
      ),
    );
  }
  final accepted = await RecipientRepository(dio: dio).acceptInvitation(
    invitation.id,
  );
  await ensureWorkspaceKeyring(
    masterKey,
    dio,
    invitation.workspaceId,
    refresh: true,
    userId: identity.userId,
  );
  return accepted;
}

Future<WorkspaceKeyring> rotateWorkspaceEpoch(
  SecretKey masterKey,
  Dio dio,
  String workspaceId, {
  List<String> removeUserIds = const [],
}) async {
  final current = await ensureWorkspaceKeyring(
    masterKey,
    dio,
    workspaceId,
    refresh: true,
  );
  if (current.currentEpoch >= 9007199254740991) {
    throw const WorkspaceRecipientKeyError(
      'The workspace cannot advance its key epoch.',
    );
  }
  final nextEpoch = current.currentEpoch + 1;
  final repository = RecipientRepository(dio: dio);
  final members = await repository.members(workspaceId);
  final removed = removeUserIds.toSet();
  final nextKey = generateWorkspaceKey();
  final wraps = <recipient_crypto.RecipientWorkspaceKeyWrap>[
    for (final member in members)
      if (!removed.contains(member.userId))
        await wrapWorkspaceKeyForUser(
          dio,
          workspaceId,
          nextKey,
          nextEpoch,
          member.userId,
        ),
  ];
  final installedEpoch = await repository.rotateEpoch(
    workspaceId,
    expectedEpoch: current.currentEpoch,
    newEpoch: nextEpoch,
    wraps: wraps,
    removeUserIds: removeUserIds,
  );
  final next = WorkspaceKeyring(
    keys: {...current.keys, nextEpoch: nextKey},
    currentEpoch: installedEpoch,
  );
  installWorkspaceKeyring(workspaceId, next);
  return next;
}
