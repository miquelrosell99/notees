import 'dart:convert';
import 'dart:io';
import 'dart:isolate';
import 'dart:math';
import 'dart:typed_data';

import 'package:cryptography/cryptography.dart';
import 'package:pointycastle/key_derivators/api.dart' show ScryptParameters;
import 'package:pointycastle/key_derivators/scrypt.dart' show Scrypt;

import '../../services/sync_metrics.dart';
import './hlc.dart';
import './operation_envelope.dart';

/// The scrypt parameters every client and the server agree on
/// (`SCRYPT_PARAMS` in crypto.ts, `KDF_N/R/P` in apps/server/src/auth.ts) —
/// the MINTING defaults for new records. The unwrap side derives with the
/// RECORD-carried parameters instead (see [_scryptParamsFromRecord]).
/// N=131072, r=8, p=1, dkLen=32.
const scryptN = 131072;
const scryptR = 8;
const scryptP = 1;
const scryptKeyLength = 32;

/// The accepted window for the record-carried scrypt parameters, mirroring
/// the TS reference's `SCRYPT_PARAM_LIMITS`: below the floor a record is
/// weaker than the accepted minimum (fail loud rather than unwrap under a
/// weak KDF), above the ceiling a corrupted or hostile record would
/// allocate unreasonable scrypt scratch before any verifier can be checked
/// (worst case inside the window is 256 MiB).
const scryptMinN = 1 << 14;
const scryptMaxN = 1 << 18;
const scryptMaxR = 8;
const scryptMaxP = 4;

/// The record's scrypt parameters, validated against the accepted window
/// BEFORE any scratch is allocated.
({int n, int r, int p}) _scryptParamsFromRecord(KdfRecord record) {
  final n = record.n;
  final r = record.r;
  final p = record.p;
  if (n < scryptMinN || n > scryptMaxN || n & (n - 1) != 0) {
    throw FormatException('unsupported scrypt N in kdf record: $n');
  }
  if (r < 1 || r > scryptMaxR) {
    throw FormatException('unsupported scrypt r in kdf record: $r');
  }
  if (p < 1 || p > scryptMaxP) {
    throw FormatException('unsupported scrypt p in kdf record: $p');
  }
  return (n: n, r: r, p: p);
}

/// The account's password-wrapped master key record (server
/// `createKdfRecord`, KdfRecord in crypto.ts): scrypt parameters + salt, the
/// master key wrapped with the password-derived key (`iv ‖ tag ‖ ct` b64u),
/// and the verifier — HMAC-SHA256 over the DERIVED key with
/// "notees-key-check" — so a wrong password is detectable before the unwrap.
class KdfRecord {
  const KdfRecord({
    required this.algorithm,
    required this.n,
    required this.r,
    required this.p,
    required this.salt,
    required this.wrappedMasterKey,
    required this.keyVerifier,
  });

  final String algorithm;
  final int n;
  final int r;
  final int p;
  final String salt;
  final String wrappedMasterKey;
  final String keyVerifier;

  factory KdfRecord.fromJson(Map<String, dynamic> json) => KdfRecord(
        algorithm: json['algorithm'] as String? ?? 'scrypt',
        n: (json['N'] as num?)?.toInt() ?? scryptN,
        r: (json['r'] as num?)?.toInt() ?? scryptR,
        p: (json['p'] as num?)?.toInt() ?? scryptP,
        salt: json['salt'] as String,
        wrappedMasterKey: json['wrappedMasterKey'] as String,
        keyVerifier: json['keyVerifier'] as String,
      );

  Map<String, dynamic> toJson() => {
        'algorithm': algorithm,
        'N': n,
        'r': r,
        'p': p,
        'salt': salt,
        'wrappedMasterKey': wrappedMasterKey,
        'keyVerifier': keyVerifier,
      };
}

/// Cryptographically secure random bytes (shared by every seal helper).
Uint8List randomBytes(int length) {
  final random = Random.secure();
  return Uint8List.fromList(
    List<int>.generate(length, (_) => random.nextInt(256)),
  );
}

/// Constant-time equality for byte strings (the verifier check —
/// `constantTimeEqual` in crypto.ts).
bool _constantTimeEqual(List<int> a, List<int> b) {
  if (a.length != b.length) return false;
  var diff = 0;
  for (var i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff == 0;
}

/// Derives the 32-byte password wrap key via scrypt (pointycastle —
/// package:cryptography has no scrypt). Pure Dart; N=131072 needs ~128MiB
/// of scratch, so this is the expensive step of login (the same cost the
/// web/GTK clients pay). The unwrap path passes the RECORD-carried
/// parameters (validated by [_scryptParamsFromRecord]) — the record is the
/// versioned KDF contract, so a future strengthening opens on every shipped
/// client without a format break.
Uint8List deriveScryptKeyBytes(
  String password,
  List<int> salt, {
  int? n,
  int? r,
  int? p,
}) {
  final derivator = Scrypt()
    ..init(
      ScryptParameters(
        n ?? scryptN,
        r ?? scryptR,
        p ?? scryptP,
        scryptKeyLength,
        Uint8List.fromList(salt),
      ),
    );
  final passwordBytes = Uint8List.fromList(utf8.encode(password));
  final out = Uint8List(scryptKeyLength);
  derivator.deriveKey(passwordBytes, 0, out, 0);
  return out;
}

/// Off-isolate [deriveScryptKeyBytes] for login/unlock paths: pointycastle
/// scrypt is synchronous pure Dart (~128 MiB scratch at N=131072), so running
/// it on a worker isolate keeps the UI event loop responsive.
Future<Uint8List> deriveScryptKeyBytesAsync(
  String password,
  List<int> salt, {
  int? n,
  int? r,
  int? p,
}) async {
  // Unit/widget tests run FakeAsync zones where un-pumped isolate ports stall;
  // production and AOT drive probes run on a worker isolate off the UI thread.
  if (Platform.environment['FLUTTER_TEST'] == 'true') {
    return deriveScryptKeyBytes(password, salt, n: n, r: r, p: p);
  }
  final sw = Stopwatch()..start();
  return Isolate.run(
    () => deriveScryptKeyBytes(password, salt, n: n, r: r, p: p),
  ).whenComplete(() {
    SyncMetrics.instance.record('auth.scrypt', sw.elapsedMicroseconds);
  });
}

/// `keyVerifierOf` in crypto.ts: HMAC-SHA256(derivedKey, "notees-key-check").
Future<List<int>> keyVerifierBytes(List<int> derivedKeyBytes) async {
  final mac = await Hmac.sha256().calculateMac(
    utf8.encode('notees-key-check'),
    secretKey: SecretKey(derivedKeyBytes),
  );
  return mac.bytes;
}

/// A fresh random 256-bit master key (`generateMasterKey` in crypto.ts).
SecretKey generateMasterKey() => SecretKey(randomBytes(32));

/// Wraps [masterKey] with the password-derived key into a [KdfRecord]
/// (`createKdfRecord` in crypto.ts).
Future<KdfRecord> createKdfRecord(SecretKey masterKey, String password) async {
  final salt = randomBytes(16);
  final wrapKeyBytes = await deriveScryptKeyBytesAsync(password, salt);
  final iv = randomBytes(12);
  final box = await AesGcm.with256bits().encrypt(
    await masterKey.extractBytes(),
    secretKey: SecretKey(wrapKeyBytes),
    nonce: iv,
  );
  return KdfRecord(
    algorithm: 'scrypt',
    n: scryptN,
    r: scryptR,
    p: scryptP,
    salt: b64uEncode(salt),
    // iv ‖ tag ‖ ct — the server record's layout, tag BEFORE ct (the
    // payload slot's ct field is the opposite order, documented below).
    wrappedMasterKey: b64uEncode(
      Uint8List.fromList([...iv, ...box.mac.bytes, ...box.cipherText]),
    ),
    keyVerifier: b64uEncode(await keyVerifierBytes(wrapKeyBytes)),
  );
}

/// Opens a [KdfRecord] with [password] (`unwrapMasterKey` in crypto.ts).
/// Fail-fast: the verifier is over the derived key, so a wrong password is
/// rejected before the wrapped key is touched. The derivation honors the
/// record's scrypt parameters — validated against the accepted window
/// BEFORE any scratch is allocated.
Future<SecretKey> unwrapMasterKey(String password, KdfRecord record) async {
  final salt = b64uDecode(record.salt);
  final params = _scryptParamsFromRecord(record);
  final wrapKeyBytes = await deriveScryptKeyBytesAsync(
    password,
    salt,
    n: params.n,
    r: params.r,
    p: params.p,
  );
  final expected = b64uDecode(record.keyVerifier);
  final actual = await keyVerifierBytes(wrapKeyBytes);
  if (!_constantTimeEqual(actual, expected)) {
    throw StateError('master-key verifier mismatch (wrong password)');
  }
  final raw = b64uDecode(record.wrappedMasterKey);
  if (raw.length < 12 + 16 + 1) {
    throw const FormatException('wrapped master key is too short');
  }
  final box = SecretBox(
    raw.sublist(28), // ct
    nonce: Uint8List.fromList(raw.sublist(0, 12)),
    mac: Mac(raw.sublist(12, 28)),
  );
  final masterBytes = await AesGcm.with256bits().decrypt(
    box,
    secretKey: SecretKey(wrapKeyBytes),
  );
  return SecretKey(masterBytes);
}

/// A fresh random 256-bit workspace key (`generateWorkspaceKey` in crypto.ts).
SecretKey generateWorkspaceKey() => SecretKey(randomBytes(32));

/// Wraps [workspaceKey] with the account [masterKey]: b64u of
/// `iv ‖ tag ‖ ct` (`wrapWorkspaceKey` in crypto.ts — the same layout as the
/// KDF record, opposite order from the payload slot's ct field).
Future<String> wrapWorkspaceKey(
  SecretKey masterKey,
  SecretKey workspaceKey,
) async {
  final iv = randomBytes(12);
  final box = await AesGcm.with256bits().encrypt(
    await workspaceKey.extractBytes(),
    secretKey: masterKey,
    nonce: iv,
  );
  return b64uEncode(
    Uint8List.fromList([...iv, ...box.mac.bytes, ...box.cipherText]),
  );
}

/// Inverse of [wrapWorkspaceKey] (`unwrapWorkspaceKey` in crypto.ts).
Future<SecretKey> unwrapWorkspaceKey(
  SecretKey masterKey,
  String wrapped,
) async {
  final raw = b64uDecode(wrapped);
  if (raw.length < 12 + 16 + 1) {
    throw const FormatException('wrapped workspace key is too short');
  }
  final box = SecretBox(
    raw.sublist(28),
    nonce: Uint8List.fromList(raw.sublist(0, 12)),
    mac: Mac(raw.sublist(12, 28)),
  );
  final bytes = await AesGcm.with256bits().decrypt(box, secretKey: masterKey);
  return SecretKey(bytes);
}

/// Seals one payload as the `{"$e": {iv, ct}}` slot (`encryptPayload` in
/// crypto.ts): iv = b64u(12-byte nonce), ct = b64u(tag(16) ‖ ct) — TAG FIRST,
/// the opposite order from the wrapped keys above.
Future<Map<String, dynamic>> encryptPayload(
  SecretKey workspaceKey,
  String aad,
  Map<String, dynamic> payload,
) async {
  final iv = randomBytes(12);
  final box = await AesGcm.with256bits().encrypt(
    utf8.encode(jsonEncode(payload)),
    secretKey: workspaceKey,
    aad: utf8.encode(aad),
    nonce: iv,
  );
  return {
    r'$e': {
      'iv': b64uEncode(iv),
      'ct': b64uEncode(
        Uint8List.fromList([...box.mac.bytes, ...box.cipherText]),
      ),
    },
  };
}

/// Size-bucket multiples in bytes (`PADDING_BUCKET_SIZES` in crypto.ts).
const paddingBucketSizes = [256, 1024, 4096, 16384];

/// Rounds an inner record's serialized byte length up to a multiple of
/// [bucketSize] by adding a random `pad` field (`padInnerEnvelope` in crypto.ts).
/// `bucketSize <= 0` leaves [inner] untouched.
Map<String, dynamic> padInnerEnvelope(Map<String, dynamic> inner, int bucketSize) {
  if (bucketSize <= 0) return inner;
  final base = utf8.encode(jsonEncode(inner)).length;
  final target = ((base + 10 + bucketSize - 1) ~/ bucketSize) * bucketSize;
  final rawPadBytes = ((target - base - 10) * 3 + 3) ~/ 4;
  return {
    ...inner,
    'pad': b64uEncode(randomBytes(rawPadBytes < 1 ? 1 : rawPadBytes)),
  };
}

/// Seals a local v4 envelope into the clear wire stub (`encryptEnvelope` in
/// crypto.ts): only `{ id, protocolVersion: 4, workspaceId, keyEpoch, keyId?,
/// payload: { $e } }` stays clear.
Future<WireEnvelope> encryptEnvelope(
  SecretKey workspaceKey,
  OperationEnvelope envelope, {
  int paddingBucket = 0,
  int? keyEpoch,
}) async {
  final epoch = keyEpoch ?? envelope.keyEpoch;
  final aad = envelopeAad(WireEnvelope(
    id: envelope.id,
    workspaceId: envelope.workspaceId,
    keyEpoch: epoch,
    keyId: envelope.keyId,
    payload: const {},
  ));
  final inner = padInnerEnvelope(envelope.toInnerJson(), paddingBucket);
  final slot = await encryptPayload(workspaceKey, aad, inner);
  return WireEnvelope(
    id: envelope.id,
    workspaceId: envelope.workspaceId,
    keyEpoch: epoch,
    keyId: envelope.keyId,
    payload: slot,
  );
}

/// Seals a snapshot blob: raw bytes `iv ‖ tag ‖ ct` (`encryptBytes` in
/// crypto.ts).
Future<Uint8List> encryptBytes(SecretKey workspaceKey, Uint8List bytes) async {
  final iv = randomBytes(12);
  final box = await AesGcm.with256bits().encrypt(
    bytes,
    secretKey: workspaceKey,
    nonce: iv,
  );
  return Uint8List.fromList([...iv, ...box.mac.bytes, ...box.cipherText]);
}

/// Inverse of [encryptBytes] (`decryptBytes` in crypto.ts). Lets
/// [SecretBoxAuthenticationError] propagate on a wrong key or tampering.
Future<Uint8List> decryptBytes(
  SecretKey workspaceKey,
  Uint8List bytes,
) async {
  if (bytes.length < 12 + 16 + 1) {
    throw const FormatException('sealed blob is too short');
  }
  final box = SecretBox(
    bytes.sublist(28),
    nonce: Uint8List.fromList(bytes.sublist(0, 12)),
    mac: Mac(bytes.sublist(12, 28)),
  );
  final plain = await AesGcm.with256bits().decrypt(
    box,
    secretKey: workspaceKey,
  );
  return Uint8List.fromList(plain);
}

Future<void> _encryptFileWorker((List<int>, String, String) args) async {
  final (keyBytes, sourcePath, destinationPath) = args;
  final bytes = await File(sourcePath).readAsBytes();
  final iv = randomBytes(12);
  final box = await AesGcm.with256bits().encrypt(
    bytes,
    secretKey: SecretKey(keyBytes),
    nonce: iv,
  );
  final sink = File(destinationPath).openWrite();
  sink.add(iv);
  sink.add(box.mac.bytes);
  sink.add(box.cipherText);
  await sink.flush();
  await sink.close();
}

Future<void> _decryptFileWorker((List<int>, String, String) args) async {
  final (keyBytes, sourcePath, destinationPath) = args;
  final bytes = await File(sourcePath).readAsBytes();
  if (bytes.length < 12 + 16 + 1) {
    throw const FormatException('sealed blob is too short');
  }
  final box = SecretBox(
    Uint8List.sublistView(bytes, 28),
    nonce: Uint8List.sublistView(bytes, 0, 12),
    mac: Mac(Uint8List.sublistView(bytes, 12, 28)),
  );
  final plain = await AesGcm.with256bits().decrypt(
    box,
    secretKey: SecretKey(keyBytes),
  );
  final Uint8List out = plain is Uint8List ? plain : Uint8List.fromList(plain);
  final sink = File(destinationPath).openWrite();
  sink.add(out);
  await sink.flush();
  await sink.close();
}

/// File-based counterpart of [encryptBytes]: seals `iv(12) ‖ tag(16) ‖ ct`
/// on a worker isolate in app/profile runs (only the 32-byte raw key crosses;
/// zero ciphertext/plaintext buffers on the UI isolate). Wire format unchanged.
Future<void> encryptBytesToFile(
  SecretKey workspaceKey,
  String sourcePath,
  String destinationPath,
) async {
  final keyBytes = await exportWorkspaceKey(workspaceKey);
  final args = (keyBytes, sourcePath, destinationPath);
  if (Platform.environment['FLUTTER_TEST'] == 'true') {
    await _encryptFileWorker(args);
    return;
  }
  await Isolate.run(() => _encryptFileWorker(args));
}

/// File-based inverse of [encryptBytes]: single-shot AES-256-GCM (wire format
/// unchanged) on a worker isolate in app/profile runs; authentication errors
/// propagate on wrong key or tampering.
Future<void> decryptBytesToFile(
  SecretKey workspaceKey,
  String sourcePath,
  String destinationPath,
) async {
  final keyBytes = await exportWorkspaceKey(workspaceKey);
  final args = (keyBytes, sourcePath, destinationPath);
  if (Platform.environment['FLUTTER_TEST'] == 'true') {
    await _decryptFileWorker(args);
    return;
  }
  await Isolate.run(() => _decryptFileWorker(args));
}

/// The raw 32-byte key behind a [SecretKey] (`exportWorkspaceKey` in
/// crypto.ts).
Future<Uint8List> exportWorkspaceKey(SecretKey workspaceKey) async {
  final raw = await workspaceKey.extractBytes();
  if (raw.length != 32) {
    throw FormatException(
      'workspace key must be 32 raw bytes, got ${raw.length}',
    );
  }
  return Uint8List.fromList(raw);
}

/// E2EE payload decryption (the `{"$e": {iv, ct}}` slot) — a Dart port of
/// `packages/protocol/src/crypto.ts` (WebCrypto reference) for the GTK/
/// Flutter lockstep corpus. AES-256-GCM via `package:cryptography`;
/// base64url via `dart:convert` with manual padding (the wire form is
/// UNPADDED b64u; decode re-pads).
///
/// The fixture/envelope contract (WIRE.md v4, `envelope-encrypted.json`):
///  - `crypto.workspaceKey` = b64u of the raw 32-byte AES key;
///  - AAD = `${id}.${workspaceId}.${keyEpoch}.${keyId ?? ''}`;
///  - slot `iv` = b64u of the 12-byte GCM nonce;
///  - slot `ct` = b64u of `tag(16) ‖ ct` — TAG FIRST;
///  - plaintext = UTF-8 JSON of the inner v4 record (plus optional `pad`).
///
/// Runtime custody (sync boundary): SyncV2Service decrypts `$e` envelopes
/// before apply and encrypts a copy at push when a workspace key is
/// installed; with no key (locked) sealed envelopes fail loud. Keys are
/// memory-only (never persisted).
/// Unpadded on the wire (crypto.ts `b64uEncode` strips `=+$/`).
String b64uEncode(List<int> bytes) {
  final encoded = base64UrlEncode(bytes);
  final pad = encoded.indexOf('=');
  return pad == -1 ? encoded : encoded.substring(0, pad);
}

/// Unpadded-on-the-wire b64u; decode re-pads to a multiple of 4.
List<int> b64uDecode(String text) {
  final padded = text + '=' * ((4 - text.length % 4) % 4);
  try {
    return base64Url.decode(padded);
  } on FormatException {
    throw FormatException('invalid base64url: $text');
  }
}

/// GCM AAD binds a ciphertext to its v4 stub (`envelopeAad` in crypto.ts):
/// `${id}.${workspaceId}.${keyEpoch}.${keyId ?? ''}`.
String envelopeAad(WireEnvelope wire) =>
    '${wire.id}.${wire.workspaceId}.${wire.keyEpoch}.${wire.keyId ?? ''}';

/// Fresh random 256-bit subtree key (`generateSubtreeKeyBytes` in crypto.ts).
Uint8List generateSubtreeKeyBytes() => randomBytes(32);

/// Public routing id of a subtree key: `b64u(SHA-256(key))[0..32]`.
Future<String> subtreeKeyIdOf(List<int> subtreeKeyBytes) async {
  final digest = await Sha256().hash(subtreeKeyBytes);
  return b64uEncode(digest.bytes).substring(0, 32);
}

/// Fresh random 256-bit bearer write-capability token.
Uint8List generateWriteCapabilityToken() => randomBytes(32);

// --- account X25519 key-distribution keypairs + sealed key wraps --------------
//
// Sealed wrap layout (92 raw bytes):
//   b64u(ephemeralPublic(32) ‖ iv(12) ‖ tag(16) ‖ ct(32))
// ECDH = X25519(ephemeralPrivate, recipientPublic);
// wrapKey = HKDF-SHA256(ECDH, salt = ephemeralPublic ‖ recipientPublic,
//                       info = "notees-sealed-key-v1", len = 32);
// ct‖tag = AES-256-GCM(wrapKey, iv, plaintext = keyBytes, aad = recipientPublic).

const sealedKeyInfo = 'notees-sealed-key-v1';
const sealedKeyRawBytes = 32 + 12 + 16 + 32;

/// Raw 32-byte X25519 account key-distribution keypair.
class KeyDistributionKeypair {
  const KeyDistributionKeypair({required this.publicKey, required this.privateKey});

  final Uint8List publicKey;
  final Uint8List privateKey;
}

void _check32(String name, List<int> bytes) {
  if (bytes.length != 32) {
    throw FormatException('$name must be 32 bytes, got ${bytes.length}');
  }
}

/// Derive the raw 32-byte X25519 public key from a raw 32-byte seed.
Future<Uint8List> publicKeyFromPrivate(List<int> privateKeySeed) async {
  _check32('X25519 private seed', privateKeySeed);
  final pair = await X25519().newKeyPairFromSeed(privateKeySeed);
  final pub = await pair.extractPublicKey();
  return Uint8List.fromList(pub.bytes);
}

/// Mint a fresh X25519 account key-distribution keypair (raw 32-byte keys).
Future<KeyDistributionKeypair> generateKeyDistributionKeypair() async {
  final pair = await X25519().newKeyPair();
  final seed = await pair.extractPrivateKeyBytes();
  final pub = await pair.extractPublicKey();
  return KeyDistributionKeypair(
    publicKey: Uint8List.fromList(pub.bytes),
    privateKey: Uint8List.fromList(seed),
  );
}

Future<SecretKey> _sealedWrapKey(List<int> shared, List<int> salt) {
  return Hkdf(hmac: Hmac.sha256(), outputLength: 32).deriveKey(
    secretKey: SecretKey(shared),
    nonce: salt,
    info: utf8.encode(sealedKeyInfo),
  );
}

/// Seal 32 key bytes to a recipient's X25519 public key.
///
/// [ephemeralPrivateKey] / [iv] exist for deterministic known-answer
/// vectors; production callers omit them.
Future<String> sealKeyForPublicKey(
  List<int> recipientPublicKey,
  List<int> keyBytes, {
  List<int>? ephemeralPrivateKey,
  List<int>? iv,
}) async {
  _check32('recipient public key', recipientPublicKey);
  _check32('sealed key', keyBytes);
  final x25519 = X25519();
  final ephPair = await x25519.newKeyPairFromSeed(
    ephemeralPrivateKey ?? randomBytes(32),
  );
  final ephPublic = (await ephPair.extractPublicKey()).bytes;
  final shared = await (await x25519.sharedSecretKey(
    keyPair: ephPair,
    remotePublicKey: SimplePublicKey(recipientPublicKey, type: KeyPairType.x25519),
  )).extractBytes();
  final wrapKey = await _sealedWrapKey(shared, [...ephPublic, ...recipientPublicKey]);
  final nonce = iv ?? randomBytes(12);
  final box = await AesGcm.with256bits().encrypt(
    keyBytes,
    secretKey: wrapKey,
    nonce: nonce,
    aad: recipientPublicKey,
  );
  return b64uEncode(Uint8List.fromList([
    ...ephPublic,
    ...nonce,
    ...box.mac.bytes,
    ...box.cipherText,
  ]));
}

/// Open a [sealKeyForPublicKey] wrap with the recipient's raw 32-byte X25519 seed.
Future<Uint8List> openSealedKey(List<int> recipientPrivateKey, String sealedText) async {
  _check32('X25519 private seed', recipientPrivateKey);
  final raw = b64uDecode(sealedText);
  if (raw.length != sealedKeyRawBytes) {
    throw FormatException(
      'malformed sealed key: expected $sealedKeyRawBytes bytes, got ${raw.length}',
    );
  }
  final ephPublic = raw.sublist(0, 32);
  final nonce = raw.sublist(32, 44);
  final tag = raw.sublist(44, 60);
  final ct = raw.sublist(60);
  final x25519 = X25519();
  final recipientPair = await x25519.newKeyPairFromSeed(recipientPrivateKey);
  final recipientPublic = (await recipientPair.extractPublicKey()).bytes;
  final shared = await (await x25519.sharedSecretKey(
    keyPair: recipientPair,
    remotePublicKey: SimplePublicKey(ephPublic, type: KeyPairType.x25519),
  )).extractBytes();
  final wrapKey = await _sealedWrapKey(shared, [...ephPublic, ...recipientPublic]);
  try {
    final opened = await AesGcm.with256bits().decrypt(
      SecretBox(ct, nonce: nonce, mac: Mac(tag)),
      secretKey: wrapKey,
      aad: recipientPublic,
    );
    _check32('opened sealed key', opened);
    return Uint8List.fromList(opened);
  } on SecretBoxAuthenticationError catch (error) {
    throw FormatException('sealed key decryption failed: $error');
  }
}

/// Server-stored hash of a write-capability token: `b64u(SHA-256(token))`.
Future<String> writeCapabilityHashOf(List<int> tokenBytes) async {
  final digest = await Sha256().hash(tokenBytes);
  return b64uEncode(digest.bytes);
}

/// Derive the 32-byte bearer write token from the subtree key (HMAC-SHA256).
Future<Uint8List> deriveSubtreeWriteToken(List<int> subtreeKeyBytes) async {
  _check32('subtree key', subtreeKeyBytes);
  final mac = await Hmac.sha256().calculateMac(
    utf8.encode('notees-subtree-write-token-v1'),
    secretKey: SecretKey(subtreeKeyBytes),
  );
  return Uint8List.fromList(mac.bytes);
}

/// The raw 32-byte workspace key behind a fixture's `crypto.workspaceKey`.
SecretKey importWorkspaceKey(String b64uKey) {
  final raw = b64uDecode(b64uKey);
  if (raw.length != 32) {
    throw FormatException(
      'workspace key must be 32 raw bytes (b64u), got ${raw.length}',
    );
  }
  return SecretKey(raw);
}

/// Opens one `{"$e": {iv, ct}}` slot: splits the tag-first ct layout into
/// SecretBox form and decrypts with the envelope-bound AAD. Throws
/// [FormatException] on malformed slots and lets
/// [SecretBoxAuthenticationError] propagate on a wrong key/AAD/tampered
/// ciphertext (GCM authenticity).
Future<Map<String, dynamic>> decryptPayload(
  SecretKey workspaceKey,
  String aad,
  Map<String, dynamic> slot,
) async {
  final ivText = slot['iv'];
  final ctText = slot['ct'];
  if (ivText is! String || ctText is! String) {
    throw FormatException('encrypted slot must carry string iv/ct');
  }
  final iv = b64uDecode(ivText);
  if (iv.length != 12) {
    throw FormatException('GCM nonce must be 12 bytes, got ${iv.length}');
  }
  final raw = b64uDecode(ctText);
  if (raw.length < 16) {
    throw FormatException('ct must carry a 16-byte tag prefix');
  }
  // Tag-first wire layout → SecretBox(cipherText, nonce, mac).
  final cipherText = raw.sublist(16);
  final mac = Mac(raw.sublist(0, 16));
  final box = SecretBox(cipherText, nonce: iv, mac: mac);
  final algorithm = AesGcm.with256bits();
  final plain = await algorithm.decrypt(
    box,
    secretKey: workspaceKey,
    aad: utf8.encode(aad),
  );
  final decoded = jsonDecode(utf8.decode(plain));
  if (decoded is! Map<String, dynamic>) {
    throw FormatException('decrypted payload is not a JSON object');
  }
  return decoded;
}

/// Opens a sealed v4 wire stub back into the flat local envelope
/// (`decryptEnvelope` in crypto.ts). Plaintext payloads, v3 stubs, and
/// malformed inner records throw [FormatException].
Future<OperationEnvelope> decryptEnvelope(
  SecretKey workspaceKey,
  WireEnvelope wire,
) async {
  final inner = await decryptPayload(
    workspaceKey,
    envelopeAad(wire),
    wire.payload[r'$e'] as Map<String, dynamic>,
  );
  return OperationEnvelope.fromWire(wire, inner);
}

/// One archived pre-v4 envelope row (`LegacyEnvelopeInput` in crypto.ts),
/// served to members by `POST /api/relay/v2/legacy-catch-up` during the relay
/// v4 migration.
class LegacyEnvelopeInput {
  const LegacyEnvelopeInput({
    required this.id,
    required this.workspaceId,
    required this.actorId,
    required this.deviceId,
    required this.hlc,
    required this.timestamp,
    required this.opType,
    required this.affectedNodeIds,
    required this.payload,
    this.keyEpoch = 0,
    this.client,
  });

  final String id;
  final String workspaceId;
  final int keyEpoch;
  final String actorId;
  final String deviceId;
  final String? client;
  final Hlc hlc;
  final String timestamp;
  final String opType;
  final List<String> affectedNodeIds;
  final Map<String, dynamic> payload;

  factory LegacyEnvelopeInput.fromJson(Map<String, dynamic> json) {
    final hlcJson = json['hlc'];
    if (hlcJson is! Map<String, dynamic>) {
      throw FormatException('Legacy envelope has a missing hlc', json['id']);
    }
    final payload = json['payload'];
    if (payload is! Map<String, dynamic>) {
      throw FormatException('Legacy envelope has a missing payload', json['id']);
    }
    return LegacyEnvelopeInput(
      id: json['id'] as String,
      workspaceId: json['workspaceId'] as String,
      keyEpoch: (json['keyEpoch'] as num?)?.toInt() ?? 0,
      actorId: json['actorId'] as String,
      deviceId: json['deviceId'] as String,
      client: json['client'] as String?,
      hlc: Hlc.fromJson(hlcJson),
      timestamp: json['timestamp'] as String,
      opType: json['opType'] as String,
      affectedNodeIds: (json['affectedNodeIds'] as List<dynamic>? ?? const [])
          .cast<String>(),
      payload: payload,
    );
  }
}

/// Opens an archived pre-v4 envelope under the legacy `<id>.<workspaceId>`
/// AAD (`decryptLegacyEnvelope` in crypto.ts) so any member client can apply
/// it locally and publish a v4 checkpoint. Pre-E2EE plaintext payloads pass
/// through so the checkpoint re-seals them under the v4 E2EE seal.
Future<OperationEnvelope> decryptLegacyEnvelope(
  SecretKey workspaceKey,
  LegacyEnvelopeInput legacy,
) async {
  final rawPayload = legacy.payload;
  final payload = rawPayload.containsKey(r'$e')
      ? await decryptPayload(
          workspaceKey,
          '${legacy.id}.${legacy.workspaceId}',
          rawPayload[r'$e'] as Map<String, dynamic>,
        )
      : rawPayload;
  return OperationEnvelope.fromJson({
    'id': legacy.id,
    'protocolVersion': kRelayProtocolVersion,
    'workspaceId': legacy.workspaceId,
    'keyEpoch': legacy.keyEpoch,
    'actorId': legacy.actorId,
    'deviceId': legacy.deviceId,
    if (legacy.client != null) 'client': legacy.client,
    'hlc': legacy.hlc.toJson(),
    'affectedNodeIds': legacy.affectedNodeIds,
    'opType': legacy.opType,
    'timestamp': legacy.timestamp,
    'payload': payload,
  });
}

