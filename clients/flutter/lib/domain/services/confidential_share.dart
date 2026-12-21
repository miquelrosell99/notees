import 'dart:convert';

import 'package:cryptography/cryptography.dart';
import 'package:flutter/foundation.dart';
import 'package:pointycastle/key_derivators/api.dart';
import 'package:pointycastle/key_derivators/scrypt.dart';

import '../../domain/models/relay/payload_crypto.dart';
import 'share_publisher.dart';

class ConfidentialKdf {
  const ConfidentialKdf({this.n = 131072, this.r = 8, this.p = 1});

  final int n;
  final int r;
  final int p;

  Map<String, dynamic> toJson() => {
    'algorithm': 'scrypt',
    'N': n,
    'r': r,
    'p': p,
  };

  factory ConfidentialKdf.fromJson(Map<String, dynamic> json) {
    if (json['algorithm'] != 'scrypt' ||
        json['N'] is! int ||
        json['r'] is! int ||
        json['p'] is! int) {
      throw const FormatException('Unsupported confidential-share KDF');
    }
    final kdf = ConfidentialKdf(
      n: json['N'] as int,
      r: json['r'] as int,
      p: json['p'] as int,
    );
    kdf.validate();
    return kdf;
  }

  void validate() {
    if (n < 16384 || n > 262144 || n & (n - 1) != 0) {
      throw const FormatException('Unsupported scrypt N');
    }
    if (r < 1 || r > 8 || p < 1 || p > 4) {
      throw const FormatException('Unsupported scrypt cost parameters');
    }
  }
}

const confidentialKdf = ConfidentialKdf();

typedef ConfidentialKeyDeriver =
    Future<Uint8List> Function({
      required String password,
      required String salt,
      required ConfidentialKdf kdf,
    });

@visibleForTesting
ConfidentialKeyDeriver? confidentialKeyDeriverOverride;

@visibleForTesting
Uint8List deriveConfidentialKeySynchronously({
  required String password,
  required String salt,
  required ConfidentialKdf kdf,
}) => _deriveConfidentialKey({
  'password': password,
  'salt': salt,
  'kdf': kdf.toJson(),
});

class SealedConfidentialArtifact {
  const SealedConfidentialArtifact({
    required this.artifact,
    required this.salt,
    required this.kdf,
  });

  final String artifact;
  final String salt;
  final ConfidentialKdf kdf;
}

String generateConfidentialPassphrase() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  final symbols = randomBytes(
    26,
  ).map((byte) => alphabet[byte % alphabet.length]).join();
  return [
    for (var offset = 0; offset < symbols.length; offset += 5)
      symbols.substring(offset, (offset + 5).clamp(0, symbols.length)),
  ].join('-');
}

Uint8List _deriveConfidentialKey(Map<String, dynamic> input) {
  final kdf = ConfidentialKdf.fromJson(
    Map<String, dynamic>.from(input['kdf'] as Map),
  );
  final salt = Uint8List.fromList(b64uDecode(input['salt'] as String));
  final scrypt = Scrypt()
    ..init(ScryptParameters(kdf.n, kdf.r, kdf.p, 32, salt));
  return scrypt.process(utf8.encode(input['password'] as String));
}

Future<Uint8List> _keyFor(String password, String salt, ConfidentialKdf kdf) {
  kdf.validate();
  final override = confidentialKeyDeriverOverride;
  if (override != null) {
    return override(password: password, salt: salt, kdf: kdf);
  }
  return compute(_deriveConfidentialKey, {
    'password': password,
    'salt': salt,
    'kdf': kdf.toJson(),
  });
}

Future<SealedConfidentialArtifact> sealConfidentialSnapshot({
  required String workspaceId,
  required String nodeId,
  required int sourceRevision,
  required int sealedAt,
  required String html,
  required String password,
  List<int>? saltBytes,
  List<int>? ivBytes,
  ConfidentialKdf kdf = confidentialKdf,
}) async {
  if (password.isEmpty) {
    throw ArgumentError.value(password, 'password', 'Must not be empty');
  }
  final salt = Uint8List.fromList(saltBytes ?? randomBytes(16));
  if (salt.length != 16) {
    throw ArgumentError.value(salt.length, 'saltBytes', 'Must be 16 bytes');
  }
  final encodedSalt = b64uEncode(salt);
  final key = await _keyFor(password, encodedSalt, kdf);
  final sealed = await sealShareSnapshot(
    workspaceId: workspaceId,
    nodeId: nodeId,
    sourceRevision: sourceRevision,
    sealedAt: sealedAt,
    html: html,
    keyBytes: key,
    ivBytes: ivBytes,
  );
  return SealedConfidentialArtifact(
    artifact: sealed.artifact,
    salt: encodedSalt,
    kdf: kdf,
  );
}

Future<String> openConfidentialSnapshot({
  required String artifact,
  required String password,
  required String salt,
  required ConfidentialKdf kdf,
}) async {
  try {
    final envelope = jsonDecode(artifact);
    if (envelope is! Map<String, dynamic> ||
        envelope['version'] != 2 ||
        envelope['workspaceId'] is! String ||
        envelope['nodeId'] is! String ||
        envelope['sourceRevision'] is! int ||
        envelope['sealedAt'] is! int ||
        envelope['data'] is! String) {
      throw const FormatException('Invalid sealed share envelope');
    }
    final bytes = b64uDecode(envelope['data'] as String);
    if (bytes.length < 29) {
      throw const FormatException('Invalid sealed share payload');
    }
    final key = await _keyFor(password, salt, kdf);
    final aad = shareArtifactAad(
      workspaceId: envelope['workspaceId'] as String,
      nodeId: envelope['nodeId'] as String,
      sourceRevision: envelope['sourceRevision'] as int,
      sealedAt: envelope['sealedAt'] as int,
    );
    final plaintext = await AesGcm.with256bits().decrypt(
      SecretBox(
        bytes.sublist(28),
        nonce: bytes.sublist(0, 12),
        mac: Mac(bytes.sublist(12, 28)),
      ),
      secretKey: SecretKey(key),
      aad: utf8.encode(aad),
    );
    return utf8.decode(plaintext);
  } on SecretBoxAuthenticationError {
    throw const FormatException(
      'Wrong password or tampered confidential share',
    );
  }
}
