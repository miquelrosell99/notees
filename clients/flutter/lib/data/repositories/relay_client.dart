import 'dart:io';
import 'dart:typed_data';

import 'package:dio/dio.dart';

import '../../domain/models/relay/operation_envelope.dart';
import '../../domain/models/relay/relay_requests.dart';

/// HTTP client for the Notees operation-relay endpoints (protocol v2,
/// `WIRE.md` — base path `/api/relay/v2`).
///
/// The caller is expected to supply a [Dio] instance whose base URL already
/// includes `/api` (e.g. `https://notees.example.com/api`). All methods here
/// use paths relative to that base. The relay authenticates with a single-user
/// API key: the `X-API-Key` header is attached by `RelayApiKeyInterceptor`
/// in `api_client.dart` (wired per active server); when no key is stored the
/// request goes out without the header and the server's 401 surfaces.
class RelayClient {
  RelayClient({required this.dio});

  final Dio dio;

  static const _batchPath = '/relay/v2/batch';
  static const _catchUpPath = '/relay/v2/catch-up';
  static const _legacyCatchUpPath = '/relay/v2/legacy-catch-up';
  static const _snapshotPath = '/relay/v2/snapshot';
  static const _snapshotDataPath = '/relay/v2/snapshot/data';
  static const _snapshotPartPath = '/relay/v2/snapshot/data/part';
  static const _snapshotCommitPath = '/relay/v2/snapshot/data/commit';

  /// Push a batch of sealed v4 envelopes to the relay.
  ///
  /// Only routing stubs cross the wire; [actorId] optionally self-attributes
  /// the sending device's actor via `X-Actor-Id` without exposing per-op authorship.
  Future<RelayBatchResponse> pushBatch(
    List<WireEnvelope> envelopes, {
    String? actorId,
    String? writeCapability,
  }) async {
    final response = await dio.post<Map<String, dynamic>>(
      _batchPath,
      data: RelayBatchRequest(envelopes: envelopes).toJson(),
      options: Options(
        headers: {'X-Actor-Id': ?actorId, 'X-Write-Capability': ?writeCapability},
      ),
    );
    final data = response.data;
    if (data == null) {
      throw const RelayException('Empty relay batch response');
    }
    return RelayBatchResponse.fromJson(data);
  }

  /// Pull operation envelopes with a server-assigned seq greater than
  /// [afterSeq] for [workspaceId].
  ///
  /// Envelopes arrive in ascending seq order. Adopt [CatchUpResponse.nextAfterSeq]
  /// as the cursor for the next page (and as the stored cursor on the final
  /// page). The server caps [limit] to 10,000.
  Future<CatchUpResponse> catchUp({
    required String workspaceId,
    int afterSeq = 0,
    int limit = 1000,
  }) async {
    final response = await dio.post<Map<String, dynamic>>(
      _catchUpPath,
      data: CatchUpRequest(
        workspaceId: workspaceId,
        afterSeq: afterSeq,
        limit: limit,
      ).toJson(),
    );
    final data = response.data;
    if (data == null) {
      throw const RelayException('Empty relay catch-up response');
    }
    return CatchUpResponse.fromJson(data);
  }

  /// Pulls archived pre-v4 envelopes with a server seq greater than
  /// [afterSeq] (`POST /relay/v2/legacy-catch-up`, member-only). Any keyed
  /// member client decrypts them locally under the legacy AAD and publishes
  /// a v4 checkpoint, which clears the archive for all future devices.
  Future<LegacyCatchUpResponse> catchUpLegacy({
    required String workspaceId,
    int afterSeq = 0,
    int limit = 1000,
  }) async {
    final response = await dio.post<Map<String, dynamic>>(
      _legacyCatchUpPath,
      data: CatchUpRequest(
        workspaceId: workspaceId,
        afterSeq: afterSeq,
        limit: limit,
      ).toJson(),
    );
    final data = response.data;
    if (data == null) {
      throw const RelayException('Empty relay legacy catch-up response');
    }
    return LegacyCatchUpResponse.fromJson(data);
  }

  /// Fetches the workspace's E2EE wrapped key (user-custody surface,
  /// `GET /workspaces/:id/key`). Returns null when the server holds no key
  /// (404 — key existence is not revealed to non-members either). A 403
  /// (API-key principal — keys are user custody, not operator) propagates.
  Future<String?> fetchWorkspaceKey(String workspaceId) async {
    try {
      final response = await dio.get<Map<String, dynamic>>(
        '/workspaces/$workspaceId/key',
      );
      final data = response.data;
      if (data == null) {
        throw const RelayException('Empty workspace key response');
      }
      return data['wrappedKey'] as String?;
    } on DioException catch (err) {
      if (err.response?.statusCode == 404) return null;
      rethrow;
    }
  }

  /// Stores the workspace's E2EE wrapped key (`PUT /workspaces/:id/key`).
  /// First write wins server-side: a 409 means a concurrent device stored
  /// its key first — the caller re-fetches and adopts the winner (  /// semantics, never a blind upsert that would split the workspace's keys).
  Future<void> storeWorkspaceKey(
    String workspaceId,
    String wrappedKey,
  ) async {
    await dio.put<void>(
      '/workspaces/$workspaceId/key',
      data: {'wrappedKey': wrappedKey},
    );
  }

  /// Fetches the account X25519 keypair (`GET /auth/me/keys`), or null on 404.
  Future<Map<String, dynamic>?> fetchAccountKeypair() async {
    try {
      final response = await dio.get<Map<String, dynamic>>('/auth/me/keys');
      return response.data;
    } on DioException catch (err) {
      if (err.response?.statusCode == 404) return null;
      rethrow;
    }
  }

  /// Installs the account X25519 keypair (`PUT /auth/me/keys`, first write wins).
  Future<void> storeAccountKeypair({
    required String publicKey,
    required String wrappedPrivateKey,
  }) async {
    await dio.put<void>(
      '/auth/me/keys',
      data: {'publicKey': publicKey, 'wrappedPrivateKey': wrappedPrivateKey},
    );
  }

  /// Lists the caller-readable subtree key wraps for [workspaceId].
  Future<List<Map<String, dynamic>>> listSubtreeKeys(String workspaceId) async {
    final response = await dio.get<Map<String, dynamic>>(
      '/workspaces/$workspaceId/subtree-keys',
    );
    return [
      for (final row in response.data?['keys'] as List? ?? const [])
        Map<String, dynamic>.from(row as Map),
    ];
  }

  /// Registers one subtree key sealed independently for every member.
  Future<void> putSubtreeKey({
    required String workspaceId,
    required String keyId,
    required String rootNodeId,
    required List<Map<String, dynamic>> wraps,
  }) async {
    await dio.put<void>(
      '/workspaces/$workspaceId/subtree-keys/$keyId',
      data: {'rootNodeId': rootNodeId, 'wraps': wraps},
    );
  }

  /// Fetches this member's epoch wraps (`GET /workspaces/:id/keys`), or null on 404.
  Future<Map<String, dynamic>?> fetchWorkspaceKeyring(String workspaceId) async {
    try {
      final response = await dio.get<Map<String, dynamic>>(
        '/workspaces/$workspaceId/keys',
      );
      return response.data;
    } on DioException catch (err) {
      if (err.response?.statusCode == 404) return null;
      rethrow;
    }
  }

  /// Looks up an account + its X25519 public key by email (`GET /users/lookup`).
  Future<Map<String, dynamic>> lookupUser(String email) async {
    final response = await dio.get<Map<String, dynamic>>(
      '/users/lookup',
      queryParameters: {'email': email},
    );
    return response.data!;
  }

  /// Lists workspace members + the active epoch (`GET /workspaces/:id/members`).
  Future<Map<String, dynamic>> listWorkspaceMembers(String workspaceId) async {
    final response = await dio.get<Map<String, dynamic>>(
      '/workspaces/$workspaceId/members',
    );
    return response.data!;
  }

  /// Adds a member with every epoch key sealed to their X25519 public key.
  Future<void> inviteWorkspaceMember({
    required String workspaceId,
    required String email,
    required String role,
    required List<Map<String, dynamic>> keys,
  }) async {
    await dio.post<void>(
      '/workspaces/$workspaceId/members',
      data: {'email': email, 'role': role, 'keys': keys},
    );
  }

  /// Rotates the workspace keyring for the listed members (optionally removing one).
  Future<int> rotateWorkspaceKeys({
    required String workspaceId,
    required List<Map<String, String>> keys,
    String reason = 'manual',
    String? removeUserId,
  }) async {
    final response = await dio.post<Map<String, dynamic>>(
      '/workspaces/$workspaceId/keys/rotate',
      data: {
        'reason': reason,
        'keys': keys,
        'removeUserId': ?removeUserId,
      },
    );
    return (response.data!['activeEpoch'] as num).toInt();
  }

  /// Removes a member and atomically rotates the keyring for remaining members.
  Future<int> removeWorkspaceMember({
    required String workspaceId,
    required String userId,
    required List<Map<String, String>> keys,
  }) async {
    final response = await dio.delete<Map<String, dynamic>>(
      '/workspaces/$workspaceId/members/$userId',
      data: {'keys': keys},
    );
    return (response.data!['activeEpoch'] as num).toInt();
  }

  Future<Map<String, dynamic>> pruneWorkspaceLog(String workspaceId) async {
    final response = await dio.post<Map<String, dynamic>>(
      '/admin/prune',
      data: {'workspaceId': workspaceId, 'retentionDays': 0},
    );
    return response.data!;
  }

  /// Fetch the newest derived-state snapshot for [workspaceId].
  Future<LatestSnapshotResponse> latestSnapshot(String workspaceId) async {
    final response = await dio.get<Map<String, dynamic>>(
      _snapshotPath,
      queryParameters: {'workspaceId': workspaceId},
    );
    final data = response.data;
    if (data == null) {
      throw const RelayException('Empty relay snapshot response');
    }
    return LatestSnapshotResponse.fromJson(data);
  }

  /// Upload a client-produced sealed checkpoint for [workspaceId] covering
  /// [upToSeq] under [keyEpoch] (WIRE.md v4 `PUT /snapshot/data`).
  Future<void> uploadSnapshot({
    required String workspaceId,
    required Uint8List bytes,
    required int upToSeq,
    int keyEpoch = 0,
    int? storeSchemaVersion,
  }) async {
    await dio.put<List<int>>(
      _snapshotDataPath,
      queryParameters: {
        'workspaceId': workspaceId,
        'upToSeq': upToSeq,
        'keyEpoch': keyEpoch,
        'storeSchemaVersion': ?storeSchemaVersion,
      },
      data: bytes,
      options: Options(
        contentType: 'application/octet-stream',
        responseType: ResponseType.bytes,
      ),
    );
  }

  /// File-based variant of [uploadSnapshot] for the snapshot pipeline:
  /// streams the file at [path] as the PUT body without loading it into RAM.
  Future<void> uploadSnapshotFile({
    required String workspaceId,
    required String path,
    required int upToSeq,
    int keyEpoch = 0,
    int? storeSchemaVersion,
  }) async {
    final file = File(path);
    final length = await file.length();
    await dio.put<void>(
      _snapshotDataPath,
      queryParameters: {
        'workspaceId': workspaceId,
        'upToSeq': upToSeq,
        'keyEpoch': keyEpoch,
        'storeSchemaVersion': ?storeSchemaVersion,
      },
      data: file.openRead(),
      options: Options(
        contentType: 'application/octet-stream',
        headers: {Headers.contentLengthHeader: length},
      ),
    );
  }

  /// `PUT /snapshot/data/part` — stage one chunk of a multipart snapshot
  /// upload (WIRE.md). [uploadId] is a client-generated uuid; [index] is
  /// zero-based and stages exactly once (a duplicate index is 422).
  Future<void> uploadSnapshotPart({
    required String workspaceId,
    required String uploadId,
    required int index,
    required Uint8List bytes,
  }) async {
    // 201 returns {upload, index} (WIRE.md).
    await dio.put<Map<String, dynamic>>(
      _snapshotPartPath,
      queryParameters: {
        'workspaceId': workspaceId,
        'upload': uploadId,
        'index': index,
      },
      data: bytes,
      options: Options(
        contentType: 'application/octet-stream',
      ),
    );
  }

  /// `POST /snapshot/data/commit` — concatenate the upload's staged parts
  /// 0..[parts]-1 and store the sealed checkpoint covering [upToSeq] under
  /// [keyEpoch] (WIRE.md v4).
  Future<void> commitSnapshot({
    required String workspaceId,
    required String uploadId,
    required int parts,
    required int upToSeq,
    int keyEpoch = 0,
    int? storeSchemaVersion,
  }) async {
    await dio.post<void>(
      _snapshotCommitPath,
      queryParameters: {
        'workspaceId': workspaceId,
        'upload': uploadId,
        'parts': parts,
        'upToSeq': upToSeq,
        'keyEpoch': keyEpoch,
        'storeSchemaVersion': ?storeSchemaVersion,
      },
    );
  }

  /// Fetch the newest snapshot's blob for [workspaceId] as raw bytes.
  ///
  /// Returns null when the workspace has no snapshot (404). Call only after
  /// [latestSnapshot] reports `hasSnapshot` and the metadata says the
  /// snapshot is worth restoring — the blob can be large.
  Future<Uint8List?> latestSnapshotData(String workspaceId) async {
    try {
      final response = await dio.get<List<int>>(
        _snapshotDataPath,
        queryParameters: {'workspaceId': workspaceId},
        options: Options(responseType: ResponseType.bytes),
      );
      final data = response.data;
      if (data == null) return null;
      return Uint8List.fromList(data);
    } on DioException catch (err) {
      if (err.response?.statusCode == 404) return null;
      rethrow;
    }
  }

  /// Streams the newest snapshot's blob for [workspaceId] straight into
  /// [destinationPath] — the memory-flat counterpart of
  /// [latestSnapshotData] for first-sync restores, where the blob can be
  /// hundreds of MB (the file-based pipeline never holds it all in RAM).
  ///
  /// Chunks are written as they arrive; the written length is verified
  /// against content-length when the server sends one. Non-2xx responses
  /// throw [RelayException]; a partial file is deleted on failure.
  ///
  /// [onProgress] reports (received, total) bytes as chunks arrive — a
  /// first-sync restore downloads hundreds of MB (minutes at real-world
  /// speeds), and the sync chrome shows real progress. The request rides
  /// its own options: the shared 30s receive timeout would kill a
  /// multi-minute restore mid-transfer.
  Future<void> downloadSnapshotData({
    required String workspaceId,
    required String destinationPath,
    void Function(int received, int? total)? onProgress,
    Duration idleTimeout = const Duration(seconds: 30),
    int maxStallRetries = 2,
  }) async {
    for (var attempt = 0;; attempt++) {
      try {
        await _downloadSnapshotOnce(
          workspaceId: workspaceId,
          destinationPath: destinationPath,
          onProgress: onProgress,
          idleTimeout: idleTimeout,
        );
        return;
      } on SnapshotDownloadStalledException {
        try {
          final partial = File(destinationPath);
          if (await partial.exists()) await partial.delete();
        } catch (_) {}
        if (attempt >= maxStallRetries) rethrow;
      }
    }
  }

  Future<void> _downloadSnapshotOnce({
    required String workspaceId,
    required String destinationPath,
    void Function(int received, int? total)? onProgress,
    required Duration idleTimeout,
  }) async {
    final Response<dynamic> response;
    try {
      response = await dio.get<dynamic>(
        _snapshotDataPath,
        queryParameters: {'workspaceId': workspaceId},
        options: Options(
          responseType: ResponseType.stream,
          // A multi-minute restore must not die at the shared 30s ceiling.
          receiveTimeout: Duration.zero,
          // The blob is an encrypted SQLite image — incompressible, so gzip
          // only burns CPU on both ends (and splits the wire length from
          // the decoded length, which falsifies the completeness check: the
          // operator server answered an identity body of 163,115,036 bytes
          // with a gzipped content-length of 163,164,839 — the 
          // audit's "stuck on Catching up").
          headers: const {'Accept-Encoding': 'identity'},
        ),
        onReceiveProgress: (received, total) =>
            onProgress?.call(received, total < 0 ? null : total),
      );
    } on DioException catch (err) {
      final status = err.response?.statusCode;
      if (status != null && (status < 200 || status >= 300)) {
        throw RelayException('snapshot download failed with status $status');
      }
      rethrow;
    }

    final status = response.statusCode;
    if (status != null && (status < 200 || status >= 300)) {
      throw RelayException('snapshot download failed with status $status');
    }

    final data = response.data;
    // Interceptor-served (or otherwise pre-buffered) payloads have no live
    // stream to drain — write them out directly.
    if (data is List<int>) {
      await File(destinationPath).writeAsBytes(data, flush: true);
      return;
    }
    final Stream<Uint8List> stream;
    final int? contentLength;
    if (data is ResponseBody) {
      stream = data.stream;
      contentLength = _contentLengthOf(data.headers);
      // With a non-identity content-encoding the client transparently
      // DECODES the body, so the wire content-length is not the decoded
      // length — the strict equality check is only meaningful on identity
      // transfers (the download asks for identity, but a proxy may re-encode
      // anyway; the restore itself validates the image).
      if (_contentEncodingOf(data.headers) != null) {
        return _drainToFile(stream, destinationPath, idleTimeout: idleTimeout);
      }
    } else if (data is Stream<Uint8List>) {
      stream = data;
      contentLength = null;
    } else {
      throw RelayException(
        'snapshot download returned an unexpected payload '
        '(${data.runtimeType})',
      );
    }

    await _drainToFile(
      stream,
      destinationPath,
      expectedLength: contentLength,
      idleTimeout: idleTimeout,
    );
  }

  static String? _contentEncodingOf(Map<String, List<String>> headers) {
    for (final entry in headers.entries) {
      if (entry.key.toLowerCase() == 'content-encoding' &&
          entry.value.isNotEmpty) {
        final value = entry.value.first;
        return value.toLowerCase() == 'identity' ? null : value;
      }
    }
    return null;
  }

  Future<void> _drainToFile(
    Stream<Uint8List> stream,
    String destinationPath, {
    int? expectedLength,
    Duration idleTimeout = const Duration(seconds: 30),
  }) async {
    final file = File(destinationPath);
    final raf = await file.open(mode: FileMode.write);
    var written = 0;
    final guardedStream = idleTimeout > Duration.zero
        ? stream.timeout(
            idleTimeout,
            onTimeout: (sink) {
              sink.addError(const SnapshotDownloadStalledException(
                'snapshot download stalled: no bytes arrived before the idle timeout',
              ));
              sink.close();
            },
          )
        : stream;
    try {
      await for (final chunk in guardedStream) {
        await raf.writeFrom(chunk);
        written += chunk.length;
      }
      if (expectedLength != null && written != expectedLength) {
        throw RelayException(
          'snapshot download incomplete: wrote $written of '
          '$expectedLength bytes',
        );
      }
    } catch (_) {
      try {
        await file.delete();
      } catch (_) {
        // Best-effort cleanup of the partial download.
      }
      rethrow;
    } finally {
      await raf.close();
    }
  }

  static int? _contentLengthOf(Map<String, List<String>> headers) {
    for (final entry in headers.entries) {
      if (entry.key.toLowerCase() == 'content-length' &&
          entry.value.isNotEmpty) {
        return int.tryParse(entry.value.first);
      }
    }
    return null;
  }
}

/// Thrown when a streaming snapshot download receives no bytes within the
/// idle-chunk timeout — retried with a fresh GET (bounded), never a total
/// transfer deadline.
class SnapshotDownloadStalledException extends RelayException {
  const SnapshotDownloadStalledException(super.message);
}

class RelayException implements Exception {
  const RelayException(this.message);

  final String message;

  @override
  String toString() => 'RelayException: $message';
}

/// Parsed v2 wire error envelope (WIRE.md):
/// `{"error": {"code", "message", "status"}}` with stable machine codes.
class RelayWireError {
  const RelayWireError({
    required this.code,
    required this.message,
    required this.status,
  });

  final String code;
  final String message;
  final int status;

  /// Extracts the wire error from a failed request, or null when the body
  /// does not carry the envelope shape.
  static RelayWireError? tryParse(DioException error) {
    final data = error.response?.data;
    if (data is Map<String, dynamic>) {
      final err = data['error'];
      if (err is Map<String, dynamic> && err['code'] is String) {
        return RelayWireError(
          code: err['code'] as String,
          message: err['message'] as String? ?? err['code'] as String,
          status:
              (err['status'] as num?)?.toInt() ??
              error.response?.statusCode ??
              0,
        );
      }
    }
    return null;
  }

  @override
  String toString() => 'RelayWireError($code, $status): $message';
}
