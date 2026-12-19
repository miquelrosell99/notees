import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

/// Controls the opt-in Android overlay used for capture over other apps.
class BubbleService {
  BubbleService._();

  static const MethodChannel _channel = MethodChannel(
    'com.notees.notees/bubble',
  );

  static final BubbleService instance = BubbleService._();

  Future<bool> canDrawOverlays() async {
    if (defaultTargetPlatform != TargetPlatform.android) return false;
    try {
      return await _channel.invokeMethod<bool>('canDrawOverlays') ?? false;
    } on MissingPluginException {
      return false;
    }
  }

  Future<void> requestOverlayPermission() async {
    if (defaultTargetPlatform != TargetPlatform.android) return;
    try {
      await _channel.invokeMethod<void>('requestOverlayPermission');
    } on MissingPluginException {
      // Unsupported test/host platforms keep the in-app bubble fallback.
    }
  }

  Future<bool> startBubble() async {
    if (defaultTargetPlatform != TargetPlatform.android) return false;
    try {
      return await _channel.invokeMethod<bool>('startBubble') ?? false;
    } on MissingPluginException {
      return false;
    }
  }

  Future<void> stopBubble() async {
    if (defaultTargetPlatform != TargetPlatform.android) return;
    try {
      await _channel.invokeMethod<void>('stopBubble');
    } on MissingPluginException {
      // The overlay is already absent when no native implementation exists.
    }
  }
}
