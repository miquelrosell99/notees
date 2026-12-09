import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

/// The phase a live voice-recording take is in — drives the Android
/// foreground-service notification text.
enum RecordingForegroundPhase { recording, paused }

/// The Android foreground-service bridge for the voice recorder.
///
/// While a take is live, the service keeps the app process — and with it
/// the record plugin's native recorder — alive when the user backgrounds
/// the app, holding a persistent notification (tap returns to the app) and
/// the microphone foreground type Android requires for background mic
/// access (targetSdk 34+).
///
/// No-op off-Android; platform failures are logged, never thrown — the
/// take proceeds without the background guarantee.
class RecordingForegroundService {
  static const MethodChannel _channel =
      MethodChannel('com.notees.notees/recorder');

  bool get _eligible => Platform.isAndroid;

  Future<void> start(RecordingForegroundPhase phase) async {
    if (!_eligible) return;
    await _invoke('startRecordingService', {'phase': phase.name});
  }

  Future<void> updatePhase(RecordingForegroundPhase phase) async {
    if (!_eligible) return;
    await _invoke('updateRecordingService', {'phase': phase.name});
  }

  Future<void> stop() async {
    if (!_eligible) return;
    await _invoke('stopRecordingService', null);
  }

  Future<void> _invoke(String method, Map<String, dynamic>? args) async {
    try {
      await _channel.invokeMethod(method, args);
    } on MissingPluginException {
      // Test harnesses and non-Android embeddings have no plugin
      // registrant — the take proceeds without the service.
    } on PlatformException catch (e) {
      debugPrint('RecordingForegroundService: $method failed: ${e.message}');
    }
  }
}
