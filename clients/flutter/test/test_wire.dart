import 'dart:typed_data';

import 'package:cryptography/cryptography.dart';
import 'package:notees/domain/models/relay/operation_envelope.dart';
import 'package:notees/domain/models/relay/payload_crypto.dart';

/// Shared `0x42` test workspace key for sealing mock wire fixtures.
final SecretKey testWireKey =
    SecretKey(Uint8List.fromList(List<int>.filled(32, 0x42)));

/// Seals a flat plaintext v4 test envelope into its `$e` wire stub.
Future<Map<String, dynamic>> sealTestWireEnvelope(
  Map<String, dynamic> plain,
) async =>
    (await encryptEnvelope(testWireKey, OperationEnvelope.fromJson(plain)))
        .toJson();

/// Opens a sealed v4 wire stub with the shared `0x42` test key.
Future<OperationEnvelope> openTestWireEnvelope(Map<String, dynamic> wire) async =>
    decryptEnvelope(testWireKey, WireEnvelope.fromJson(wire));
