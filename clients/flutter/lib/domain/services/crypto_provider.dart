import 'dart:io';
import 'dart:typed_data';

import 'package:cryptography/cryptography.dart';

import '../models/relay/operation_envelope.dart';
import '../models/relay/payload_crypto.dart' as crypto;

abstract class EnvelopeCrypto {
  Future<OperationEnvelope> encryptEnvelope(OperationEnvelope envelope);

  Future<OperationEnvelope> decryptEnvelope(OperationEnvelope envelope);

  Future<void> encryptSnapshot(String sourcePath, String destinationPath);

  Future<void> decryptSnapshot(String sourcePath, String destinationPath);

  Future<void> refresh() async {}
}

class KeyCryptoProvider implements EnvelopeCrypto {
  const KeyCryptoProvider(this.workspaceKey);

  final SecretKey workspaceKey;

  @override
  Future<void> refresh() async {}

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
  Future<void> refresh() async {}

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

class RefreshingKeyringCryptoProvider implements EnvelopeCrypto {
  RefreshingKeyringCryptoProvider(
    WorkspaceKeyring initial,
    this._resolver,
  ) : _delegate = KeyringCryptoProvider(initial);

  final Future<WorkspaceKeyring> Function() _resolver;
  KeyringCryptoProvider _delegate;

  @override
  Future<void> refresh() async {
    _delegate = KeyringCryptoProvider(await _resolver());
  }

  @override
  Future<OperationEnvelope> encryptEnvelope(OperationEnvelope envelope) =>
      _delegate.encryptEnvelope(envelope);

  @override
  Future<OperationEnvelope> decryptEnvelope(OperationEnvelope envelope) async {
    try {
      return await _delegate.decryptEnvelope(envelope);
    } on StateError catch (error) {
      if (!_missingEpoch(error)) rethrow;
      await refresh();
      return _delegate.decryptEnvelope(envelope);
    }
  }

  @override
  Future<void> encryptSnapshot(String sourcePath, String destinationPath) =>
      _delegate.encryptSnapshot(sourcePath, destinationPath);

  @override
  Future<void> decryptSnapshot(String sourcePath, String destinationPath) async {
    try {
      await _delegate.decryptSnapshot(sourcePath, destinationPath);
    } on StateError catch (error) {
      if (!_missingEpoch(error)) rethrow;
      await refresh();
      await _delegate.decryptSnapshot(sourcePath, destinationPath);
    }
  }

  bool _missingEpoch(StateError error) =>
      error.message.startsWith('missing workspace key for epoch ');
}
