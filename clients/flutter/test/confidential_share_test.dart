import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:notees/domain/services/confidential_share.dart';

const _fastKdf = ConfidentialKdf(n: 16384, r: 8, p: 1);
const _html = '<!DOCTYPE html><title>Proyecto</title><p>hola</p>';

Future<SealedConfidentialArtifact> seal({String password = 'correct horse'}) =>
    sealConfidentialSnapshot(
      workspaceId: '10000000-0000-4000-8000-000000000001',
      nodeId: '10000000-0000-4000-8000-000000000010',
      sourceRevision: 7,
      sealedAt: 123,
      html: _html,
      password: password,
      saltBytes: List<int>.generate(16, (index) => index + 1),
      ivBytes: List<int>.generate(12, (index) => 20 + index),
      kdf: _fastKdf,
    );

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test(
    'seals and opens the versioned HTML artifact under a password',
    () async {
      final sealed = await seal();
      expect(sealed.salt, 'AQIDBAUGBwgJCgsMDQ4PEA');
      expect(sealed.kdf.toJson(), _fastKdf.toJson());
      final opened = await openConfidentialSnapshot(
        artifact: sealed.artifact,
        password: 'correct horse',
        salt: sealed.salt,
        kdf: sealed.kdf,
      );
      expect(opened, _html);
    },
  );

  test(
    'wrong passwords and authenticated-metadata tampering render nothing',
    () async {
      final sealed = await seal();
      Future<String> open(String artifact, String password) =>
          openConfidentialSnapshot(
            artifact: artifact,
            password: password,
            salt: sealed.salt,
            kdf: sealed.kdf,
          );
      await expectLater(open(sealed.artifact, 'wrong'), throwsFormatException);
      final tampered = sealed.artifact.replaceFirst(
        '"sourceRevision":7',
        '"sourceRevision":8',
      );
      await expectLater(open(tampered, 'correct horse'), throwsFormatException);
    },
  );

  test('hostile KDF parameters are rejected before derivation', () async {
    expect(
      () => ConfidentialKdf.fromJson({
        'algorithm': 'scrypt',
        'N': 1 << 30,
        'r': 8,
        'p': 1,
      }),
      throwsFormatException,
    );
    expect(
      () => ConfidentialKdf.fromJson({
        'algorithm': 'pbkdf2',
        'N': 131072,
        'r': 8,
        'p': 1,
      }),
      throwsFormatException,
    );
    expect(confidentialKdf.toJson(), {
      'algorithm': 'scrypt',
      'N': 131072,
      'r': 8,
      'p': 1,
    });
  });

  test('generated passphrase has 26 unambiguous symbols in five groups', () {
    final passphrase = generateConfidentialPassphrase();
    expect(
      RegExp(r'^([A-HJ-NP-Z2-9]{5}-){5}[A-HJ-NP-Z2-9]$').hasMatch(passphrase),
      isTrue,
    );
    expect(passphrase.replaceAll('-', ''), hasLength(26));
    expect(jsonEncode(passphrase).contains('correct horse'), isFalse);
  });
}
