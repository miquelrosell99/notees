import 'dart:io';
import 'dart:typed_data';

import 'package:cryptography/cryptography.dart';

import '../models/relay/operation_envelope.dart';
import '../models/relay/payload_crypto.dart' as crypto;

abstract interface class EnvelopeCrypto {
  Future<OperationEnvelope> encryptEnvelope(OperationEnvelope envelope);

  Future<OperationEnvelope> decryptEnvelope(OperationEnvelope envelope);

  Future<void> encryptSnapshot(String sourcePath, String destinationPath);

  Future<void> decryptSnapshot(String sourcePath, String destinationPath);
}

class KeyCryptoProvider implements EnvelopeCrypto {
  const KeyCryptoProvider(this.workspaceKey);

  final SecretKey workspaceKey;

  @override
  Future<OperationEnvelope> encryptEnvelope(OperationEnvelope envelope) =>
      crypto.encryptEnvelope(workspaceKey, envelope);

  @override
  Future<OperationEnvelope> decryptEnvelope(OperationEnvelope envelope) =>
      crypto.decryptEnvelope(workspaceKey, envelope);

  @override
  Future<void> encryptSnapshot(String sourcePath, String destinationPath) =>
      crypto.encryptBytesToFile(workspaceKey, sourcePath, destinationPath);

  @override
  Future<void> decryptSnapshot(String sourcePath, String destinationPath) =>
      crypto.decryptBytesToFile(workspaceKey, sourcePath, destinationPath);
}

class WorkspaceKeyring {
  const WorkspaceKeyring({required this.keys, required this.currentEpoch});

  final Map<int, SecretKey> keys;
  final int currentEpoch;
}

SecretKey _keyForEpoch(WorkspaceKeyring keyring, int keyEpoch) {
  _checkedProviderEpoch(keyEpoch);
  final key = keyring.keys[keyEpoch];
  if (key == null) {
    throw StateError('missing workspace key for epoch $keyEpoch');
  }
  return key;
}

void _checkedProviderEpoch(int keyEpoch) {
  if (keyEpoch < 0 || keyEpoch > 9007199254740991) {
    throw FormatException(
      'keyEpoch must be a nonnegative safe integer: $keyEpoch',
    );
  }
}

class KeyringCryptoProvider implements EnvelopeCrypto {
  const KeyringCryptoProvider(this.keyring);

  final WorkspaceKeyring keyring;

  @override
  Future<OperationEnvelope> encryptEnvelope(OperationEnvelope envelope) async {
    final keyEpoch = keyring.currentEpoch;
    return crypto.encryptEnvelope(
      _keyForEpoch(keyring, keyEpoch),
      envelope,
      keyEpoch,
    );
  }

  @override
  Future<OperationEnvelope> decryptEnvelope(OperationEnvelope envelope) async {
    if (!envelope.payload.containsKey(r'$e')) return envelope;
    return crypto.decryptEnvelope(
      _keyForEpoch(keyring, crypto.envelopeKeyEpoch(envelope)),
      envelope,
    );
  }

  @override
  Future<void> encryptSnapshot(
    String sourcePath,
    String destinationPath,
  ) async {
    final keyEpoch = keyring.currentEpoch;
    return crypto.encryptSnapshotBytesToFile(
      _keyForEpoch(keyring, keyEpoch),
      sourcePath,
      destinationPath,
      keyEpoch,
    );
  }

  @override
  Future<void> decryptSnapshot(
    String sourcePath,
    String destinationPath,
  ) async {
    final bytes = await _readSnapshotHeader(sourcePath);
    final key = _keyForEpoch(keyring, crypto.snapshotKeyEpoch(bytes));
    await crypto.decryptSnapshotBytesToFile(key, sourcePath, destinationPath);
  }
}

Future<Uint8List> _readSnapshotHeader(String sourcePath) async {
  final file = File(sourcePath);
  final raf = await file.open();
  try {
    final bytes = await raf.read(82);
    return bytes;
  } finally {
    await raf.close();
  }
}
