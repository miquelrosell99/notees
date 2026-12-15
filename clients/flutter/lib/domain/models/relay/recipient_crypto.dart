import 'dart:convert';
import 'dart:typed_data';

import 'package:cryptography/cryptography.dart';
import 'package:pointycastle/ecc/api.dart';
import 'package:pointycastle/ecc/ecc_fp.dart' as fp;

import './payload_crypto.dart';

const recipientWrapSuite = 'notees-p256-ecdh-hkdf-sha256-aes-256-gcm';
const recipientWrapVersion = 1;
const _maxSafeInteger = 9007199254740991;

final _p256 = ECDomainParameters('secp256r1');

void _assertKeyEpoch(int keyEpoch) {
  if (keyEpoch < 0 || keyEpoch > _maxSafeInteger) {
    throw FormatException(
      'keyEpoch must be a nonnegative safe integer: $keyEpoch',
    );
  }
}

void _assertExactKeys(
  Map<String, dynamic> value,
  Set<String> expected,
  String label,
) {
  if (value.length != expected.length ||
      !value.keys.toSet().containsAll(expected)) {
    throw FormatException('$label has missing or unknown fields');
  }
}

List<int> _decodeCanonicalBytes(String value, int length, String field) {
  final bytes = b64uDecode(value);
  if (bytes.length != length || b64uEncode(bytes) != value) {
    throw FormatException(
      '$field must be canonical base64url for $length bytes',
    );
  }
  return bytes;
}

BigInt _decodeUnsigned(List<int> bytes) {
  var value = BigInt.zero;
  for (final byte in bytes) {
    value = (value << 8) | BigInt.from(byte);
  }
  return value;
}

Uint8List _encodeUnsigned(BigInt value) {
  final out = Uint8List(32);
  var remaining = value;
  for (var i = out.length - 1; i >= 0; i--) {
    out[i] = (remaining & BigInt.from(0xff)).toInt();
    remaining >>= 8;
  }
  if (remaining != BigInt.zero) {
    throw StateError('P-256 integer exceeds 32 bytes');
  }
  return out;
}

class AccountAgreementPublicJwk {
  const AccountAgreementPublicJwk({required this.x, required this.y})
    : kty = 'EC',
      crv = 'P-256';

  final String kty;
  final String crv;
  final String x;
  final String y;

  factory AccountAgreementPublicJwk.fromJson(Map<String, dynamic> json) {
    _assertExactKeys(json, {'kty', 'crv', 'x', 'y'}, 'agreement public JWK');
    final kty = json['kty'];
    final crv = json['crv'];
    final x = json['x'];
    final y = json['y'];
    if (kty is! String || crv is! String || x is! String || y is! String) {
      throw const FormatException(
        'agreement public JWK fields must be strings',
      );
    }
    return AccountAgreementPublicJwk(x: x, y: y)._canonical(kty, crv);
  }

  AccountAgreementPublicJwk _canonical(String actualKty, String actualCrv) {
    if (actualKty != 'EC' || actualCrv != 'P-256') {
      throw const FormatException(
        'agreement public key must be an EC P-256 JWK',
      );
    }
    _decodeCanonicalBytes(x, 32, 'P-256 x');
    _decodeCanonicalBytes(y, 32, 'P-256 y');
    return AccountAgreementPublicJwk(x: x, y: y);
  }

  Map<String, dynamic> toJson() => {'crv': crv, 'kty': kty, 'x': x, 'y': y};
}

class AccountAgreementPrivateJwk extends AccountAgreementPublicJwk {
  const AccountAgreementPrivateJwk({
    required super.x,
    required super.y,
    required this.d,
  });

  final String d;

  factory AccountAgreementPrivateJwk.fromJson(Map<String, dynamic> json) {
    _assertExactKeys(json, {
      'kty',
      'crv',
      'x',
      'y',
      'd',
    }, 'agreement private JWK');
    final public = AccountAgreementPublicJwk.fromJson({
      'kty': json['kty'],
      'crv': json['crv'],
      'x': json['x'],
      'y': json['y'],
    });
    final d = json['d'];
    if (d is! String) {
      throw const FormatException('agreement private JWK d must be a string');
    }
    _decodeCanonicalBytes(d, 32, 'P-256 d');
    return AccountAgreementPrivateJwk(x: public.x, y: public.y, d: d);
  }

  AccountAgreementPublicJwk get publicJwk =>
      AccountAgreementPublicJwk(x: x, y: y);

  @override
  Map<String, dynamic> toJson() => {...super.toJson(), 'd': d};
}

class AccountAgreementPublicKey {
  const AccountAgreementPublicKey._(this.jwk, this.point);

  final AccountAgreementPublicJwk jwk;
  final ECPoint point;
}

class AccountAgreementPrivateKey {
  const AccountAgreementPrivateKey._(this.jwk, this.publicKey, this.scalar);

  final AccountAgreementPrivateJwk jwk;
  final AccountAgreementPublicKey publicKey;
  final BigInt scalar;
}

class AccountAgreementKeyPair {
  const AccountAgreementKeyPair({
    required this.publicKey,
    required this.privateKey,
  });

  final AccountAgreementPublicKey publicKey;
  final AccountAgreementPrivateKey privateKey;
}

ECPoint _pointFromJwk(AccountAgreementPublicJwk jwk) {
  if (jwk is AccountAgreementPrivateJwk) {
    throw const FormatException(
      'agreement public JWK must not contain private material',
    );
  }
  final canonical = jwk._canonical(jwk.kty, jwk.crv);
  final x = _decodeUnsigned(b64uDecode(canonical.x));
  final y = _decodeUnsigned(b64uDecode(canonical.y));
  final curve = _p256.curve;
  if (curve is! fp.ECCurve) {
    throw StateError('P-256 must use a prime-field curve');
  }
  final p = curve.q!;
  if (x >= p || y >= p) {
    throw const FormatException('agreement public key is not a P-256 point');
  }
  final left = (y * y) % p;
  final right =
      (x * x * x + curve.a!.toBigInteger()! * x + curve.b!.toBigInteger()!) % p;
  if (left != right) {
    throw const FormatException('agreement public key is not on P-256');
  }
  return curve.createPoint(x, y);
}

AccountAgreementPublicKey importAccountAgreementPublicKey(
  AccountAgreementPublicJwk jwk,
) {
  final canonical = jwk._canonical(jwk.kty, jwk.crv);
  return AccountAgreementPublicKey._(canonical, _pointFromJwk(canonical));
}

AccountAgreementPrivateKey importAccountAgreementPrivateKey(
  AccountAgreementPrivateJwk jwk,
) {
  final canonical = AccountAgreementPrivateJwk.fromJson(jwk.toJson());
  final scalar = _decodeUnsigned(b64uDecode(canonical.d));
  if (scalar <= BigInt.zero || scalar >= _p256.n) {
    throw const FormatException('P-256 private scalar is out of range');
  }
  final point = _p256.G * scalar;
  if (point == null || point.isInfinity) {
    throw const FormatException('P-256 private key produced an invalid point');
  }
  final publicJwk = AccountAgreementPublicJwk(
    x: b64uEncode(_encodeUnsigned(point.x!.toBigInteger()!)),
    y: b64uEncode(_encodeUnsigned(point.y!.toBigInteger()!)),
  );
  if (publicJwk.x != canonical.x || publicJwk.y != canonical.y) {
    throw const FormatException(
      'agreement private JWK public coordinates do not match d',
    );
  }
  final publicKey = importAccountAgreementPublicKey(publicJwk);
  return AccountAgreementPrivateKey._(canonical, publicKey, scalar);
}

AccountAgreementKeyPair generateAccountAgreementKeyPair() {
  late BigInt scalar;
  late ECPoint point;
  do {
    scalar = _decodeUnsigned(randomBytes(32));
    if (scalar <= BigInt.zero || scalar >= _p256.n) continue;
    final candidate = _p256.G * scalar;
    if (candidate == null || candidate.isInfinity) continue;
    point = candidate;
    break;
  } while (true);
  final publicJwk = AccountAgreementPublicJwk(
    x: b64uEncode(_encodeUnsigned(point.x!.toBigInteger()!)),
    y: b64uEncode(_encodeUnsigned(point.y!.toBigInteger()!)),
  );
  final privateJwk = AccountAgreementPrivateJwk(
    x: publicJwk.x,
    y: publicJwk.y,
    d: b64uEncode(_encodeUnsigned(scalar)),
  );
  final privateKey = importAccountAgreementPrivateKey(privateJwk);
  return AccountAgreementKeyPair(
    publicKey: privateKey.publicKey,
    privateKey: privateKey,
  );
}

AccountAgreementPublicJwk exportAccountAgreementPublicKey(
  AccountAgreementPublicKey key,
) => importAccountAgreementPublicKey(key.jwk).jwk;

AccountAgreementPrivateJwk exportAccountAgreementPrivateKey(
  AccountAgreementPrivateKey key,
) => importAccountAgreementPrivateKey(key.jwk).jwk;

Future<String> accountAgreementPublicKeyFingerprint(
  AccountAgreementPublicJwk jwk,
) async {
  final canonical = importAccountAgreementPublicKey(jwk).jwk;
  final hash = await Sha256().hash(utf8.encode(jsonEncode(canonical.toJson())));
  return b64uEncode(hash.bytes);
}

Future<String> wrapAccountAgreementPrivateKey(
  SecretKey masterKey,
  AccountAgreementPrivateKey privateKey,
) async {
  final iv = randomBytes(12);
  final plaintext = utf8.encode(
    jsonEncode(exportAccountAgreementPrivateKey(privateKey).toJson()),
  );
  final box = await AesGcm.with256bits().encrypt(
    plaintext,
    secretKey: masterKey,
    nonce: iv,
  );
  return b64uEncode(
    Uint8List.fromList([...iv, ...box.mac.bytes, ...box.cipherText]),
  );
}

Future<AccountAgreementPrivateKey> unwrapAccountAgreementPrivateKey(
  SecretKey masterKey,
  String wrapped,
) async {
  final raw = b64uDecode(wrapped);
  if (raw.length < 28) {
    throw const FormatException('sealed key is shorter than iv ‖ tag');
  }
  final plaintext = await AesGcm.with256bits().decrypt(
    SecretBox(
      raw.sublist(28),
      nonce: raw.sublist(0, 12),
      mac: Mac(raw.sublist(12, 28)),
    ),
    secretKey: masterKey,
  );
  final decoded = jsonDecode(utf8.decode(plaintext));
  if (decoded is! Map<String, dynamic>) {
    throw const FormatException('unwrapped agreement private key is not a JWK');
  }
  return importAccountAgreementPrivateKey(
    AccountAgreementPrivateJwk.fromJson(decoded),
  );
}

class RecipientKeyContext {
  const RecipientKeyContext({
    required this.workspaceId,
    required this.recipientId,
    required this.keyEpoch,
  });

  final String workspaceId;
  final String recipientId;
  final int keyEpoch;

  RecipientKeyContext copyWith({
    String? workspaceId,
    String? recipientId,
    int? keyEpoch,
  }) => RecipientKeyContext(
    workspaceId: workspaceId ?? this.workspaceId,
    recipientId: recipientId ?? this.recipientId,
    keyEpoch: keyEpoch ?? this.keyEpoch,
  );

  void validate() {
    if (workspaceId.isEmpty) {
      throw const FormatException(
        'recipient wrap workspaceId must be a nonempty string',
      );
    }
    if (recipientId.isEmpty) {
      throw const FormatException(
        'recipient wrap recipientId must be a nonempty string',
      );
    }
    _assertKeyEpoch(keyEpoch);
  }
}

class RecipientWorkspaceKeyWrap {
  const RecipientWorkspaceKeyWrap({
    required this.suite,
    required this.version,
    required this.workspaceId,
    required this.recipientId,
    required this.keyEpoch,
    required this.ephemeralPublicJwk,
    required this.salt,
    required this.sealedKey,
  });

  final String suite;
  final int version;
  final String workspaceId;
  final String recipientId;
  final int keyEpoch;
  final AccountAgreementPublicJwk ephemeralPublicJwk;
  final String salt;
  final String sealedKey;

  factory RecipientWorkspaceKeyWrap.fromJson(Map<String, dynamic> json) {
    _assertExactKeys(json, {
      'suite',
      'version',
      'workspaceId',
      'recipientId',
      'keyEpoch',
      'ephemeralPublicJwk',
      'salt',
      'sealedKey',
    }, 'recipient workspace-key wrap');
    final ephemeral = json['ephemeralPublicJwk'];
    if (ephemeral is! Map<String, dynamic>) {
      throw const FormatException(
        'recipient wrap ephemeralPublicJwk must be an object',
      );
    }
    final wrap = RecipientWorkspaceKeyWrap(
      suite: json['suite'] as String,
      version: json['version'] as int,
      workspaceId: json['workspaceId'] as String,
      recipientId: json['recipientId'] as String,
      keyEpoch: json['keyEpoch'] as int,
      ephemeralPublicJwk: AccountAgreementPublicJwk.fromJson(ephemeral),
      salt: json['salt'] as String,
      sealedKey: json['sealedKey'] as String,
    );
    wrap._validate();
    return wrap;
  }

  RecipientKeyContext get context => RecipientKeyContext(
    workspaceId: workspaceId,
    recipientId: recipientId,
    keyEpoch: keyEpoch,
  );

  RecipientWorkspaceKeyWrap copyWith({
    String? suite,
    int? version,
    String? workspaceId,
    String? recipientId,
    int? keyEpoch,
    AccountAgreementPublicJwk? ephemeralPublicJwk,
    String? salt,
    String? sealedKey,
  }) => RecipientWorkspaceKeyWrap(
    suite: suite ?? this.suite,
    version: version ?? this.version,
    workspaceId: workspaceId ?? this.workspaceId,
    recipientId: recipientId ?? this.recipientId,
    keyEpoch: keyEpoch ?? this.keyEpoch,
    ephemeralPublicJwk: ephemeralPublicJwk ?? this.ephemeralPublicJwk,
    salt: salt ?? this.salt,
    sealedKey: sealedKey ?? this.sealedKey,
  );

  void _validate() {
    if (suite != recipientWrapSuite) {
      throw FormatException('unsupported recipient wrap suite: $suite');
    }
    if (version != recipientWrapVersion) {
      throw FormatException('unsupported recipient wrap version: $version');
    }
    context.validate();
    importAccountAgreementPublicKey(ephemeralPublicJwk);
    _decodeCanonicalBytes(salt, 16, 'recipient wrap salt');
    if (sealedKey.isEmpty) {
      throw const FormatException(
        'recipient wrap sealedKey must be nonempty base64url',
      );
    }
  }

  Map<String, dynamic> toJson() => {
    'suite': suite,
    'version': version,
    'workspaceId': workspaceId,
    'recipientId': recipientId,
    'keyEpoch': keyEpoch,
    'ephemeralPublicJwk': ephemeralPublicJwk.toJson(),
    'salt': salt,
    'sealedKey': sealedKey,
  };
}

String recipientWrapHkdfContext(RecipientKeyContext context) {
  context.validate();
  return jsonEncode([
    'notees-recipient-workspace-key',
    recipientWrapSuite,
    recipientWrapVersion,
    context.workspaceId,
    context.recipientId,
    context.keyEpoch,
  ]);
}

Future<SecretKey> _deriveWrapKey(
  AccountAgreementPrivateKey privateKey,
  AccountAgreementPublicKey publicKey,
  List<int> salt,
  RecipientKeyContext context,
) async {
  final sharedPoint = publicKey.point * privateKey.scalar;
  if (sharedPoint == null || sharedPoint.isInfinity) {
    throw const FormatException('P-256 ECDH produced an invalid shared point');
  }
  final shared = _encodeUnsigned(sharedPoint.x!.toBigInteger()!);
  return Hkdf(hmac: Hmac.sha256(), outputLength: 32).deriveKey(
    secretKey: SecretKey(shared),
    nonce: salt,
    info: utf8.encode(recipientWrapHkdfContext(context)),
  );
}

Future<RecipientWorkspaceKeyWrap> wrapWorkspaceKeyForRecipient(
  AccountAgreementPublicKey recipientPublicKey,
  SecretKey workspaceKey,
  RecipientKeyContext context,
) async {
  context.validate();
  importAccountAgreementPublicKey(recipientPublicKey.jwk);
  final ephemeral = generateAccountAgreementKeyPair();
  final salt = randomBytes(16);
  final wrapKey = await _deriveWrapKey(
    ephemeral.privateKey,
    recipientPublicKey,
    salt,
    context,
  );
  final workspaceBytes = await exportWorkspaceKey(workspaceKey);
  final iv = randomBytes(12);
  final box = await AesGcm.with256bits().encrypt(
    workspaceBytes,
    secretKey: wrapKey,
    nonce: iv,
  );
  return RecipientWorkspaceKeyWrap(
    suite: recipientWrapSuite,
    version: recipientWrapVersion,
    workspaceId: context.workspaceId,
    recipientId: context.recipientId,
    keyEpoch: context.keyEpoch,
    ephemeralPublicJwk: exportAccountAgreementPublicKey(ephemeral.publicKey),
    salt: b64uEncode(salt),
    sealedKey: b64uEncode(
      Uint8List.fromList([...iv, ...box.mac.bytes, ...box.cipherText]),
    ),
  );
}

Future<SecretKey> openWorkspaceKeyForRecipient(
  AccountAgreementPrivateKey recipientPrivateKey,
  RecipientWorkspaceKeyWrap wrap,
  RecipientKeyContext expectedContext,
) async {
  expectedContext.validate();
  wrap._validate();
  if (wrap.workspaceId != expectedContext.workspaceId ||
      wrap.recipientId != expectedContext.recipientId ||
      wrap.keyEpoch != expectedContext.keyEpoch) {
    throw const FormatException(
      'recipient wrap context does not match the expected workspace, '
      'recipient, and epoch',
    );
  }
  final ephemeralPublicKey = importAccountAgreementPublicKey(
    wrap.ephemeralPublicJwk,
  );
  final wrapKey = await _deriveWrapKey(
    recipientPrivateKey,
    ephemeralPublicKey,
    b64uDecode(wrap.salt),
    expectedContext,
  );
  final raw = b64uDecode(wrap.sealedKey);
  if (raw.length < 28) {
    throw const FormatException('sealed key is shorter than iv ‖ tag');
  }
  final plaintext = await AesGcm.with256bits().decrypt(
    SecretBox(
      raw.sublist(28),
      nonce: raw.sublist(0, 12),
      mac: Mac(raw.sublist(12, 28)),
    ),
    secretKey: wrapKey,
  );
  if (plaintext.length != 32) {
    throw FormatException(
      'recipient wrap opened ${plaintext.length} workspace-key bytes',
    );
  }
  return SecretKey(plaintext);
}
