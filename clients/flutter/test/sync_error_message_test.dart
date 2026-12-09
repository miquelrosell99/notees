import 'dart:io';

import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/core/utils/sync_error_message.dart';

void main() {
  group('humanizeSyncError', () {
    test('connection failures become one honest sentence', () {
      expect(
        humanizeSyncError(
          DioException(
            requestOptions: RequestOptions(path: '/x'),
            type: DioExceptionType.connectionError,
          ),
        ),
        'Could not reach the server',
      );
      expect(
        humanizeSyncError(
          DioException(
            requestOptions: RequestOptions(path: '/x'),
            type: DioExceptionType.connectionTimeout,
          ),
        ),
        'Could not reach the server',
      );
      expect(
        humanizeSyncError(
          DioException(
            requestOptions: RequestOptions(path: '/x'),
            type: DioExceptionType.unknown,
            error: const SocketException('nope'),
          ),
        ),
        'Could not reach the server',
      );
    });

    test('timeouts and server errors', () {
      expect(
        humanizeSyncError(
          DioException(
            requestOptions: RequestOptions(path: '/x'),
            type: DioExceptionType.receiveTimeout,
          ),
        ),
        'The server took too long to respond',
      );
      expect(
        humanizeSyncError(
          DioException(
            requestOptions: RequestOptions(path: '/x'),
            response: Response(
              requestOptions: RequestOptions(path: '/x'),
              statusCode: 502,
            ),
            type: DioExceptionType.badResponse,
          ),
        ),
        'The server had a problem (502) — your changes are safe on this device',
      );
      expect(
        humanizeSyncError(
          DioException(
            requestOptions: RequestOptions(path: '/x'),
            response: Response(
              requestOptions: RequestOptions(path: '/x'),
              statusCode: 401,
            ),
            type: DioExceptionType.badResponse,
          ),
        ),
        'Your session expired — sign in again',
      );
      expect(
        humanizeSyncError(
          DioException(
            requestOptions: RequestOptions(path: '/x'),
            response: Response(
              requestOptions: RequestOptions(path: '/x'),
              statusCode: 413,
            ),
            type: DioExceptionType.badResponse,
          ),
        ),
        'The data is too large for the server to accept',
      );
    });

    test('short strings pass through; long dumps truncate to their prefix', () {
      expect(humanizeSyncError('connection refused'), 'connection refused');
      final dump = 'Sync error: attachment upload failed: ${'x' * 500}';
      final result = humanizeSyncError(dump);
      expect(result.length, lessThanOrEqualTo(160));
      expect(result.endsWith('…'), isTrue);
      expect(result.startsWith('Sync error: attachment upload failed'), isTrue);
    });
  });
}
