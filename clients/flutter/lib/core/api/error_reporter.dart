import 'dart:io';

import 'package:dio/dio.dart';
import 'package:material_ui/material_ui.dart';
import 'package:path_provider/path_provider.dart';

/// Global navigator key used to show error dialogs from interceptors.
final GlobalKey<NavigatorState> apiErrorNavigatorKey = GlobalKey<NavigatorState>();

/// Logs outgoing requests and records failed responses to a file so they can
/// be inspected without `adb logcat`. Never interrupts the user: errors are
/// for logs and the contextual sync surfaces — this reporter deliberately
/// shows NO dialogs (a transient server failure must never stack modal
/// dialogs over whatever the user is doing).
class ApiErrorReporter extends Interceptor {
  @override
  void onRequest(RequestOptions options, RequestInterceptorHandler handler) {
    debugPrint('[API] ${options.method} ${options.uri}');
    handler.next(options);
  }

  @override
  void onError(DioException err, ErrorInterceptorHandler handler) async {
    final response = err.response;
    final status = response?.statusCode;
    final method = err.requestOptions.method;
    final uri = err.requestOptions.uri.toString();
    final data = response?.data;
    // Never stringify a binary body — a bytes payload can be huge.
    final detail = data is Map<String, dynamic>
        ? (data['detail'] ?? data['message'] ?? data.toString())
        : data is String
            ? data
            : data == null
                ? null
                : '<${data.runtimeType}>';

    final message = '[$method $status] $uri\n${detail ?? err.message}';
    debugPrint('[API ERROR] $message');

    await _appendLog(message);

    handler.next(err);
  }

  Future<void> _appendLog(String message) async {
    try {
      final dir = await getApplicationDocumentsDirectory();
      final file = File('${dir.path}/api_errors.log');
      final timestamp = DateTime.now().toIso8601String();
      await file.writeAsString('$timestamp $message\n\n', mode: FileMode.append);
    } catch (_) {
      // Logging must never crash the app.
    }
  }
}
