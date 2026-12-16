import 'dart:typed_data';

import 'package:cryptography/cryptography.dart';

import '../models/relay/operation_envelope.dart';
import '../models/relay/payload_crypto.dart' as crypto;
import '../models/relay/payload_crypto.dart' show b64uDecode;

/// Epoch keys + optional subtree capability keys held by one device
/// (`WorkspaceKeyring` in `packages/sync/src/crypto-provider.ts`).
class WorkspaceKeyring {
  WorkspaceKeyring({
    required this.activeEpoch,
    required Map<int, SecretKey> epochKeys,
    Map<String, SecretKey>? subtreeKeys,
    Map<String, String>? writeCapabilities,
    this.paddingBucket = 0,
  })  : epochKeys = Map.unmodifiable(epochKeys),
        subtreeKeys = Map.unmodifiable(subtreeKeys ?? const {}),
        writeCapabilities = Map.unmodifiable(writeCapabilities ?? const {});

  final int activeEpoch;
  final Map<int, SecretKey> epochKeys;
  final Map<String, SecretKey> subtreeKeys;
  final Map<String, String> writeCapabilities;
  final int paddingBucket;

  String? writeCapabilityFor(String keyId) => writeCapabilities[keyId];
}

/// Keyring-backed E2EE provider (`keyringCryptoProvider` in crypto-provider.ts):
/// outgoing envelopes + snapshots seal under [WorkspaceKeyring.activeEpoch];
/// incoming envelopes select the key by `keyId` (subtree) or `keyEpoch` (epoch).
class KeyringCrypto {
  KeyringCrypto(this.keyring);

  final WorkspaceKeyring keyring;

  int get activeEpoch => keyring.activeEpoch;

  Future<WireEnvelope> encryptEnvelope(OperationEnvelope envelope) {
    final key = envelope.keyId != null
        ? _subtreeKey(envelope.keyId!)
        : _epochKey(keyring.activeEpoch);
    return crypto.encryptEnvelope(
      key,
      envelope,
      paddingBucket: keyring.paddingBucket,
      keyEpoch: keyring.activeEpoch,
    );
  }

  Future<OperationEnvelope> decryptEnvelope(WireEnvelope wire) {
    final key = wire.keyId != null
        ? _subtreeKey(wire.keyId!)
        : _epochKey(wire.keyEpoch);
    return crypto.decryptEnvelope(key, wire);
  }

  Future<OperationEnvelope> decryptLegacyEnvelope(
    crypto.LegacyEnvelopeInput legacy,
  ) =>
      crypto.decryptLegacyEnvelope(_epochKey(legacy.keyEpoch), legacy);

  Future<Uint8List> encryptBytes(Uint8List bytes) =>
      crypto.encryptBytes(_epochKey(keyring.activeEpoch), bytes);

  Future<Uint8List> decryptBytes(Uint8List bytes, {int? keyEpoch}) =>
      crypto.decryptBytes(_epochKey(keyEpoch ?? keyring.activeEpoch), bytes);

  SecretKey _epochKey(int epoch) {
    final key = keyring.epochKeys[epoch];
    if (key == null) {
      throw StateError(
        'workspace key epoch $epoch is not in this device\'s keyring',
      );
    }
    return key;
  }

  SecretKey _subtreeKey(String keyId) {
    final key = keyring.subtreeKeys[keyId];
    if (key == null) {
      throw StateError('subtree key $keyId is not in this device\'s keyring');
    }
    return key;
  }
}

/// Open a member's `GET /workspaces/:id/keys` rows into a [KeyringCrypto].
///
/// 92-byte wraps open with [privateSeed] (X25519); 60-byte wraps open directly
/// under [masterKey]. Fails loud when the active epoch is absent.
Future<KeyringCrypto> keyringFromWraps({
  required SecretKey masterKey,
  required int activeEpoch,
  required List<Map<String, dynamic>> wraps,
  List<int>? privateSeed,
  int paddingBucket = 0,
}) async {
  final epochKeys = <int, SecretKey>{};
  for (final row in wraps) {
    final epoch = row['epoch'] as int;
    final wrapped = row['wrappedKey'] as String;
    if (b64uDecode(wrapped).length == crypto.sealedKeyRawBytes) {
      final seed = privateSeed;
      if (seed == null) {
        throw StateError(
          'workspace key epoch $epoch is X25519-sealed but no account keypair is available',
        );
      }
      epochKeys[epoch] = SecretKey(await crypto.openSealedKey(seed, wrapped));
    } else {
      epochKeys[epoch] = await crypto.unwrapWorkspaceKey(masterKey, wrapped);
    }
  }
  if (!epochKeys.containsKey(activeEpoch)) {
    throw StateError(
      'workspace active key epoch $activeEpoch is missing from this member\'s keyring',
    );
  }
  return KeyringCrypto(
    WorkspaceKeyring(
      activeEpoch: activeEpoch,
      epochKeys: epochKeys,
      paddingBucket: paddingBucket,
    ),
  );
}
