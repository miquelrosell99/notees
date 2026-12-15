import 'dart:typed_data';

import 'package:cryptography/cryptography.dart';

import '../models/relay/operation_envelope.dart';
import '../models/relay/payload_crypto.dart' as crypto;

/// Epoch keys + optional subtree capability keys held by one device
/// (`WorkspaceKeyring` in `packages/sync/src/crypto-provider.ts`).
class WorkspaceKeyring {
  WorkspaceKeyring({
    required this.activeEpoch,
    required Map<int, SecretKey> epochKeys,
    Map<String, SecretKey>? subtreeKeys,
    this.paddingBucket = 0,
  })  : epochKeys = Map.unmodifiable(epochKeys),
        subtreeKeys = Map.unmodifiable(subtreeKeys ?? const {});

  final int activeEpoch;
  final Map<int, SecretKey> epochKeys;
  final Map<String, SecretKey> subtreeKeys;
  final int paddingBucket;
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
