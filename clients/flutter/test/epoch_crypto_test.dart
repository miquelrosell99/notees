import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:cryptography/cryptography.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/domain/models/relay/hlc.dart';
import 'package:notees/domain/models/relay/operation_envelope.dart';
import 'package:notees/domain/models/relay/operation_payloads.dart';
import 'package:notees/domain/models/relay/payload_crypto.dart';
import 'package:notees/domain/services/crypto_provider.dart';

void main() {
  const workspaceId = '0192a000-0000-7000-8000-000000000001';
  final fixture =
      jsonDecode(
            File(
              'test/fixtures/wire/envelope-encrypted-mixed-epochs.json',
            ).readAsStringSync(),
          )
          as Map<String, dynamic>;
  final cryptoFixture = fixture['crypto'] as Map<String, dynamic>;
  final encodedKeys = cryptoFixture['workspaceKeys'] as Map<String, dynamic>;
  final keys = {
    for (final entry in encodedKeys.entries)
      int.parse(entry.key): importWorkspaceKey(entry.value as String),
  };
  final provider = KeyringCryptoProvider(
    WorkspaceKeyring(keys: keys, currentEpoch: 1),
  );
  final fixtureEnvelopes = (fixture['envelopes'] as List<dynamic>)
      .cast<Map<String, dynamic>>()
      .map(OperationEnvelope.fromJson)
      .toList();

  OperationEnvelope plainEnvelope() => OperationEnvelope(
    id: '0192a000-0000-7000-8000-0000000000fa',
    workspaceId: workspaceId,
    actorId: '0192a000-0000-7000-8000-000000000002',
    deviceId: 'epoch-test',
    hlc: const Hlc(physical: 1727200000000, logical: 0),
    affectedNodeIds: const ['0192a000-0000-7000-8000-0000000000fc'],
    opType: 'object.create',
    payload: const {
      'objectId': '0192a000-0000-7000-8000-0000000000fc',
      'contentAst': [
        {'type': 'text', 'text': 'Encrypted fixture page'},
      ],
      'isEmbedded': false,
      'classIds': <String>[],
    },
    timestamp: '2024-09-24T17:46:40.000Z',
  );

  test(
    'mixed-epoch fixture selects each envelope key and replays plaintext',
    () async {
      expect(envelopeKeyEpoch(fixtureEnvelopes[0]), 0);
      expect(envelopeKeyEpoch(fixtureEnvelopes[1]), 1);
      final opened = [
        for (final envelope in fixtureEnvelopes)
          await provider.decryptEnvelope(envelope),
      ];
      expect(opened[0].payload, plainEnvelope().payload);
      expect(opened[1].payload, {
        'objectId': '0192a000-0000-7000-8000-0000000000fc',
        'icon': 'book',
      });
      for (final envelope in opened) {
        expect(
          () => OperationPayloads.validatePayload(
            envelope.opType,
            envelope.payload,
          ),
          returnsNormally,
        );
      }
    },
  );

  test(
    'provider writes current epochs and opens legacy envelopes unchanged',
    () async {
      final plain = plainEnvelope();
      final legacy = await encryptEnvelope(keys[0]!, plain);
      expect(legacy.toJson().containsKey('keyEpoch'), isFalse);
      expect(envelopeKeyEpoch(legacy), 0);

      final current = await provider.encryptEnvelope(plain);
      expect(current.keyEpoch, 1);
      expect((await provider.decryptEnvelope(legacy)).payload, plain.payload);
      expect((await provider.decryptEnvelope(current)).payload, plain.payload);
      expect(current.id, plain.id);
      expect(current.hlc, plain.hlc);

      final wrongAad = current.copyWith(
        id: '0192a000-0000-7000-8000-0000000000ff',
      );
      await expectLater(
        provider.decryptEnvelope(wrongAad),
        throwsA(isA<SecretBoxAuthenticationError>()),
      );
      await expectLater(
        provider.decryptEnvelope(legacy.copyWith(keyEpoch: -1)),
        throwsFormatException,
      );
    },
  );

  test(
    'snapshot prefixes select epochs while epoch zero keeps legacy bytes',
    () async {
      final bytes = Uint8List.fromList([1, 2, 3, 250]);
      final legacy = await encryptSnapshotBytes(keys[0]!, bytes, 0);
      expect(legacy.length, 12 + 16 + bytes.length);
      expect(snapshotKeyEpoch(legacy), 0);
      expect(await decryptBytes(keys[0]!, legacy), bytes);
      expect(await decryptSnapshotBytes(keys[0]!, legacy), bytes);

      final current = await encryptSnapshotBytes(keys[1]!, bytes, 1);
      expect(snapshotKeyEpoch(current), 1);
      expect(utf8.decode(current.sublist(0, 22)), 'notees-key-epoch:v1:1\n');
      expect(await decryptSnapshotBytes(keys[1]!, current), bytes);
      await expectLater(
        decryptSnapshotBytes(keys[0]!, current),
        throwsA(isA<SecretBoxAuthenticationError>()),
      );
      expect(
        () => snapshotKeyEpoch(
          Uint8List.fromList(
            utf8.encode('notees-key-epoch:v2:1\nnot-a-snapshot'),
          ),
        ),
        throwsFormatException,
      );
    },
  );

  test(
    'file provider preserves legacy snapshots and prefixes current writes',
    () async {
      final tempDir = await Directory.systemTemp.createTemp('notees_epoch');
      addTearDown(() => tempDir.delete(recursive: true));
      final plainPath = '${tempDir.path}/plain.db';
      final sealedPath = '${tempDir.path}/sealed.db';
      final openedPath = '${tempDir.path}/opened.db';
      final bytes = Uint8List.fromList(
        List<int>.generate(1024, (index) => index % 256),
      );
      await File(plainPath).writeAsBytes(bytes);

      await provider.encryptSnapshot(plainPath, sealedPath);
      final current = await File(sealedPath).readAsBytes();
      expect(snapshotKeyEpoch(current), 1);
      await provider.decryptSnapshot(sealedPath, openedPath);
      expect(await File(openedPath).readAsBytes(), bytes);

      final legacyProvider = KeyCryptoProvider(keys[0]!);
      await legacyProvider.encryptSnapshot(plainPath, sealedPath);
      final legacy = await File(sealedPath).readAsBytes();
      expect(snapshotKeyEpoch(legacy), 0);
      expect(legacy.length, 12 + 16 + bytes.length);
      await provider.decryptSnapshot(sealedPath, openedPath);
      expect(await File(openedPath).readAsBytes(), bytes);
    },
  );

  test('refreshing provider adopts a new epoch on live envelope and snapshot reads',
      () async {
    final refreshing = RefreshingKeyringCryptoProvider(
      WorkspaceKeyring(keys: {0: keys[0]!}, currentEpoch: 0),
      () async => provider.keyring,
    );
    final plain = plainEnvelope();
    final sealed = await provider.encryptEnvelope(plain);
    expect((await refreshing.decryptEnvelope(sealed)).payload, plain.payload);

    final tempDir = await Directory.systemTemp.createTemp('notees_epoch_refresh');
    addTearDown(() => tempDir.delete(recursive: true));
    final source = '${tempDir.path}/source.db';
    final sealedPath = '${tempDir.path}/sealed.db';
    final opened = '${tempDir.path}/opened.db';
    final bytes = Uint8List.fromList([4, 3, 2, 1]);
    await File(source).writeAsBytes(bytes);
    await provider.encryptSnapshot(source, sealedPath);
    await refreshing.decryptSnapshot(sealedPath, opened);
    expect(await File(opened).readAsBytes(), bytes);
  });

  test(
    'missing epoch keys fail loudly and plaintext is refused',
    () async {
      final withoutLegacy = KeyringCryptoProvider(
        WorkspaceKeyring(keys: {1: keys[1]!}, currentEpoch: 1),
      );
      await expectLater(
        withoutLegacy.decryptEnvelope(fixtureEnvelopes[0]),
        throwsA(
          isA<StateError>().having(
            (error) => error.message,
            'message',
            contains('epoch 0'),
          ),
        ),
      );

      final provider = KeyringCryptoProvider(
        WorkspaceKeyring(keys: {0: keys[0]!}, currentEpoch: 0),
      );
      final plain = plainEnvelope();
      await expectLater(provider.decryptEnvelope(plain), throwsA(isA<FormatException>()));
    },
  );
}
