import 'dart:io';

import 'package:dio/dio.dart';

/// Turns sync failures into one honest, human sentence — the raw
/// `DioException` dump ("DioException [bad response]: null 502 Bad Gateway
/// …") is for logs; user-facing surfaces show this. Short non-Dio strings
/// (already-readable applier messages, test fixtures) pass through.
String humanizeSyncError(Object error) {
  if (error is DioException) {
    final status = error.response?.statusCode;
    if (status != null) {
      if (status == 413) {
        return 'The data is too large for the server to accept';
      }
      if (status == 401 || status == 403) {
        return 'Your session expired — sign in again';
      }
      if (status >= 500) {
        return 'The server had a problem ($status) — your changes are safe '
            'on this device';
      }
      if (status >= 400) {
        return 'The server rejected the request ($status)';
      }
    }
    final type = error.type;
    if (type == DioExceptionType.connectionError ||
        type == DioExceptionType.connectionTimeout ||
        (type == DioExceptionType.unknown && error.error is SocketException)) {
      return 'Could not reach the server';
    }
    if (type == DioExceptionType.receiveTimeout ||
        type == DioExceptionType.sendTimeout) {
      return 'The server took too long to respond';
    }
    final message = error.message;
    if (message != null && message.length <= 120) return message;
    return 'Network error (${type.name})';
  }
  final text = error.toString();
  if (text.length <= 160) return text;
  // Long raw errors (e.g. an offline-queue message carrying a nested
  // exception dump) still get their useful prefix — never the old
  // "Unexpected error (String)" runtimeType noise (audit W3).
  return '${text.substring(0, 157)}…';
}
