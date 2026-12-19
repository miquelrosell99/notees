import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

/// Payload delivered by an incoming Android share intent.
class SharePayload {
  const SharePayload({this.text, this.imagePaths = const []});

  final String? text;
  final List<String> imagePaths;

  String? get imagePath => imagePaths.isEmpty ? null : imagePaths.first;
  bool get hasImage => imagePaths.isNotEmpty;
  bool get hasContent => text?.isNotEmpty == true || hasImage;

  factory SharePayload.fromMap(dynamic arguments) {
    if (arguments is! Map) return const SharePayload();
    final text = arguments['text'] as String?;
    final paths = <String>[
      ...?(arguments['imagePaths'] as List<dynamic>?)
          ?.whereType<String>()
          .where((path) => path.isNotEmpty),
      if (arguments['imagePath'] case final String path when path.isNotEmpty)
        path,
    ];
    return SharePayload(
      text: text?.isNotEmpty == true ? text : null,
      imagePaths: List.unmodifiable(paths.toSet()),
    );
  }

  Map<String, dynamic> toMap() => {
    if (text != null) 'text': text,
    if (hasImage) 'imagePaths': imagePaths,
    'imagePath': ?imagePath,
  };
}

/// Receives Android intents (share, deep link) via a platform MethodChannel.
class IntentReceiver {
  IntentReceiver._();
  static final IntentReceiver instance = IntentReceiver._();

  static const _channel = MethodChannel('com.notees.notees/intents');

  final _shareController = StreamController<SharePayload>.broadcast();
  final _deepLinkController = StreamController<String>.broadcast();
  final _quickNoteTileController = StreamController<void>.broadcast();
  final _audioNoteTileController = StreamController<void>.broadcast();

  Stream<SharePayload> get onShare => _shareController.stream;
  Stream<String> get onDeepLink => _deepLinkController.stream;
  Stream<void> get onQuickNoteTile => _quickNoteTileController.stream;
  Stream<void> get onAudioNoteTile => _audioNoteTileController.stream;

  bool _initialized = false;
  SharePayload? _pendingShare;

  /// The newest unconsumed share. Keeping it above the widget tree prevents a
  /// capture received before authentication from disappearing.
  SharePayload? get pendingShare => _pendingShare;

  void clearPendingShare() => _pendingShare = null;

  void _publishShare(SharePayload payload) {
    if (!payload.hasContent) return;
    _pendingShare = payload;
    _shareController.add(payload);
  }

  Future<void> initialize() async {
    if (_initialized) return;
    if (defaultTargetPlatform != TargetPlatform.android) return;
    _initialized = true;

    _channel.setMethodCallHandler((call) async {
      switch (call.method) {
        case 'onShare':
          _publishShare(SharePayload.fromMap(call.arguments));
          return null;
        case 'onDeepLink':
          final link = call.arguments as String?;
          if (link != null) _deepLinkController.add(link);
          return null;
        case 'onQuickNoteTile':
          _quickNoteTileController.add(null);
          return null;
        case 'onAudioNoteTile':
          _audioNoteTileController.add(null);
          return null;
      }
      return null;
    });

    try {
      final pendingShare = await _channel.invokeMethod<Map<dynamic, dynamic>>(
        'getPendingShare',
      );
      if (pendingShare != null) {
        _publishShare(SharePayload.fromMap(pendingShare));
      }
      final pendingLink = await _channel.invokeMethod<String>(
        'getPendingDeepLink',
      );
      if (pendingLink != null) _deepLinkController.add(pendingLink);
      final pendingQuickNote = await _channel.invokeMethod<bool>(
        'getPendingQuickNoteTile',
      );
      if (pendingQuickNote == true) _quickNoteTileController.add(null);
      final pendingAudioNote = await _channel.invokeMethod<bool>(
        'getPendingAudioNoteTile',
      );
      if (pendingAudioNote == true) _audioNoteTileController.add(null);
    } on PlatformException catch (_) {
      // Platform channel not available (e.g., iOS or tests).
    }
  }

  @visibleForTesting
  void debugResetForTests() {
    _initialized = false;
    _pendingShare = null;
  }
}
