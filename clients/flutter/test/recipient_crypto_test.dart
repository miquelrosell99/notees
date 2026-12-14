import 'dart:convert';
import 'dart:io';

import 'package:cryptography/cryptography.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/domain/models/relay/payload_crypto.dart';
import 'package:notees/domain/models/relay/recipient_crypto.dart';

void main() {
  final vector =
      jsonDecode(
            File(
              '../../packages/protocol/test-vectors/recipient-crypto.json',
            ).readAsStringSync(),
          )
          as Map<String, dynamic>;
  final account = vector['account'] as Map<String, dynamic>;
  final recipientVector = vector['recipientWrap'] as Map<String, dynamic>;
  final publicJwk = AccountAgreementPublicJwk.fromJson(
    account['publicJwk'] as Map<String, dynamic>,
  );
  final privateJwk = AccountAgreementPrivateJwk.fromJson(
    account['privateJwk'] as Map<String, dynamic>,
  );
  final context = RecipientKeyContext(
    workspaceId: recipientVector['workspaceId'] as String,
    recipientId: recipientVector['recipientId'] as String,
    keyEpoch: recipientVector['keyEpoch'] as int,
  );

  RecipientWorkspaceKeyWrap vectorWrap() {
    final json = Map<String, dynamic>.from(recipientVector)
      ..remove('ephemeralPrivateJwk')
      ..remove('sealedKeyIvB64u')
      ..remove('hkdfContext')
      ..remove('workspaceKeyB64u');
    return RecipientWorkspaceKeyWrap.fromJson(json);
  }

  test(
    'known vector pins canonical JWK fingerprint and exact HKDF context',
    () async {
      expect(
        await accountAgreementPublicKeyFingerprint(publicJwk),
        account['fingerprint'],
      );
      expect(recipientWrapHkdfContext(context), recipientVector['hkdfContext']);
    },
  );

  test(
    'known vector opens both seals and recovers the exact JWK and key bytes',
    () async {
      final masterKey = SecretKey(
        b64uDecode(account['masterKeyB64u'] as String),
      );
      final privateKey = await unwrapAccountAgreementPrivateKey(
        masterKey,
        account['wrappedPrivateKey'] as String,
      );
      expect(
        exportAccountAgreementPrivateKey(privateKey).toJson(),
        privateJwk.toJson(),
      );
      expect(
        exportAccountAgreementPublicKey(privateKey.publicKey).toJson(),
        publicJwk.toJson(),
      );

      final workspaceKey = await openWorkspaceKeyForRecipient(
        privateKey,
        vectorWrap(),
        context,
      );
      expect(
        await exportWorkspaceKey(workspaceKey),
        b64uDecode(recipientVector['workspaceKeyB64u'] as String),
      );
    },
  );

  test(
    'generated identities round-trip private wrapping and recipient wraps',
    () async {
      final pair = generateAccountAgreementKeyPair();
      final importedPublic = importAccountAgreementPublicKey(
        exportAccountAgreementPublicKey(pair.publicKey),
      );
      final importedPrivate = importAccountAgreementPrivateKey(
        exportAccountAgreementPrivateKey(pair.privateKey),
      );
      expect(
        exportedCoordinates(importedPublic),
        exportedCoordinates(pair.publicKey),
      );

      final masterKey = generateMasterKey();
      final wrappedPrivate = await wrapAccountAgreementPrivateKey(
        masterKey,
        pair.privateKey,
      );
      final unwrappedPrivate = await unwrapAccountAgreementPrivateKey(
        masterKey,
        wrappedPrivate,
      );
      final workspaceKey = generateWorkspaceKey();
      final first = await wrapWorkspaceKeyForRecipient(
        importedPublic,
        workspaceKey,
        context,
      );
      final second = await wrapWorkspaceKeyForRecipient(
        importedPublic,
        workspaceKey,
        context,
      );
      expect(first.suite, recipientWrapSuite);
      expect(first.version, recipientWrapVersion);
      expect(
        first.ephemeralPublicJwk.toJson(),
        isNot(second.ephemeralPublicJwk.toJson()),
      );
      expect(first.salt, isNot(second.salt));
      expect(first.sealedKey, isNot(second.sealedKey));

      final opened = await openWorkspaceKeyForRecipient(
        unwrappedPrivate,
        first,
        context,
      );
      expect(await opened.extractBytes(), await workspaceKey.extractBytes());
      expect(importedPrivate.jwk.toJson(), pair.privateKey.jwk.toJson());
      await expectLater(
        unwrapAccountAgreementPrivateKey(generateMasterKey(), wrappedPrivate),
        throwsA(isA<SecretBoxAuthenticationError>()),
      );
    },
  );

  test('wrong recipient, workspace, epoch, and private key fail', () async {
    final privateKey = importAccountAgreementPrivateKey(privateJwk);
    for (final wrong in [
      context.copyWith(recipientId: 'other-recipient'),
      context.copyWith(workspaceId: 'other-workspace'),
      context.copyWith(keyEpoch: context.keyEpoch + 1),
    ]) {
      await expectLater(
        openWorkspaceKeyForRecipient(privateKey, vectorWrap(), wrong),
        throwsA(
          isA<FormatException>().having(
            (error) => error.message,
            'message',
            contains('context'),
          ),
        ),
      );
    }
    await expectLater(
      openWorkspaceKeyForRecipient(
        generateAccountAgreementKeyPair().privateKey,
        vectorWrap(),
        context,
      ),
      throwsA(isA<SecretBoxAuthenticationError>()),
    );
  });

  test(
    'suite, version, unknown fields, invalid epochs, and tampering fail',
    () async {
      final privateKey = importAccountAgreementPrivateKey(privateJwk);
      await expectLater(
        openWorkspaceKeyForRecipient(
          privateKey,
          vectorWrap().copyWith(suite: 'other-suite'),
          context,
        ),
        throwsFormatException,
      );
      await expectLater(
        openWorkspaceKeyForRecipient(
          privateKey,
          vectorWrap().copyWith(version: 2),
          context,
        ),
        throwsFormatException,
      );
      expect(
        () => RecipientWorkspaceKeyWrap.fromJson({
          ...vectorWrap().toJson(),
          'extra': true,
        }),
        throwsFormatException,
      );
      expect(
        () => recipientWrapHkdfContext(context.copyWith(keyEpoch: -1)),
        throwsFormatException,
      );
      await expectLater(
        wrapWorkspaceKeyForRecipient(
          privateKey.publicKey,
          generateWorkspaceKey(),
          context.copyWith(keyEpoch: -1),
        ),
        throwsFormatException,
      );

      final sealed = b64uDecode(vectorWrap().sealedKey);
      sealed[sealed.length - 1] ^= 1;
      await expectLater(
        openWorkspaceKeyForRecipient(
          privateKey,
          vectorWrap().copyWith(sealedKey: b64uEncode(sealed)),
          context,
        ),
        throwsA(isA<SecretBoxAuthenticationError>()),
      );
    },
  );
}

List<int> exportedCoordinates(AccountAgreementPublicKey key) => [
  ...b64uDecode(key.jwk.x),
  ...b64uDecode(key.jwk.y),
];
