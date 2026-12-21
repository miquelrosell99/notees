import 'dart:typed_data';

import 'package:cryptography/cryptography.dart';
import 'package:dio/dio.dart';

import '../../domain/models/relay/asset_crypto.dart';
import '../../domain/models/relay/payload_crypto.dart';
import '../../domain/services/keyring_crypto.dart';
import 'asset_repository.dart';
import 'shared_space_projection_repository.dart';

class SharedSpaceCopiedAsset {
  const SharedSpaceCopiedAsset({
    required this.sourceAssetId,
    required this.asset,
    this.uploaded = true,
  });

  final String sourceAssetId;
  final SharedSpaceAssetInfo asset;
  final bool uploaded;

  Map<String, dynamic> toJson() => {
    'sourceAssetId': sourceAssetId,
    ...asset.toJson(),
    'uploaded': uploaded,
  };

  factory SharedSpaceCopiedAsset.fromJson(Map<String, dynamic> json) =>
      SharedSpaceCopiedAsset(
        sourceAssetId: json['sourceAssetId'] as String,
        asset: SharedSpaceAssetInfo.fromJson(json),
        uploaded: json['uploaded'] as bool? ?? false,
      );
}

class SharedSpaceAssetCopier {
  SharedSpaceAssetCopier({required this.dio});

  final Dio dio;

  Future<SharedSpaceCopiedAsset> copy({
    required String sourceWorkspaceId,
    required String targetWorkspaceId,
    required String sourceAssetId,
    required SharedSpaceAssetInfo info,
    required WorkspaceKeyring sourceKeyring,
    required WorkspaceKeyring targetKeyring,
  }) async {
    final headers = Options(headers: {'X-Workspace-Id': sourceWorkspaceId});
    final metadata = Asset.fromJson(
      (await dio.get<Map<String, dynamic>>(
        '/assets/$sourceAssetId/info',
        options: headers,
      )).data!,
    );
    final ivText = metadata.iv;
    if (ivText == null) {
      throw StateError(
        'shared-space asset $sourceAssetId must be sealed with a declared IV',
      );
    }
    final iv = Uint8List.fromList(b64uDecode(ivText));
    if (iv.length != 12 || b64uEncode(iv) != ivText) {
      throw StateError('shared-space asset $sourceAssetId has an invalid IV');
    }
    final sourceKey = sourceKeyring.epochKeys[metadata.keyEpoch];
    if (sourceKey == null) {
      throw StateError(
        'shared-space source key epoch ${metadata.keyEpoch} is unavailable',
      );
    }
    final targetKey = targetKeyring.epochKeys[targetKeyring.activeEpoch];
    if (targetKey == null) {
      throw StateError(
        'shared-space target key epoch ${targetKeyring.activeEpoch} is unavailable',
      );
    }
    final response = await dio.get<List<int>>(
      '/assets/$sourceAssetId',
      options: headers.copyWith(responseType: ResponseType.bytes),
    );
    final plaintext = await decryptAssetBytes(
      sourceKey,
      iv,
      Uint8List.fromList(response.data!),
    );
    final sealed = await encryptAssetBytes(targetKey, plaintext);
    final hash = (await Sha256().hash(sealed.blob)).toString();
    final upload = await dio.post<Map<String, dynamic>>(
      '/assets',
      data: FormData.fromMap({
        'file': MultipartFile.fromBytes(
          sealed.blob,
          filename: info.originalName,
          contentType: DioMediaType.parse(info.mimeType),
        ),
        'encrypted': '1',
        'mimeType': info.mimeType,
        'iv': b64uEncode(sealed.iv),
        'keyEpoch': '${targetKeyring.activeEpoch}',
      }),
      options: Options(headers: {'X-Workspace-Id': targetWorkspaceId}),
    );
    final uploaded = Asset.fromJson(upload.data!);
    if (uploaded.hash != hash || uploaded.sizeBytes != sealed.blob.length) {
      throw StateError(
        'shared-space target returned inconsistent CAS metadata',
      );
    }
    return SharedSpaceCopiedAsset(
      sourceAssetId: sourceAssetId,
      asset: SharedSpaceAssetInfo(
        assetId: uploaded.assetId,
        hash: hash,
        mimeType: info.mimeType,
        size: sealed.blob.length,
        originalName: info.originalName,
      ),
    );
  }
}
