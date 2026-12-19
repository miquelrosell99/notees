import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/native/bubble_service.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  const channel = MethodChannel('com.notees.notees/bubble');
  final messenger =
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;

  tearDown(() {
    messenger.setMockMethodCallHandler(channel, null);
    debugDefaultTargetPlatformOverride = null;
  });

  test(
    'Android overlay permission and lifecycle use the native channel',
    () async {
      debugDefaultTargetPlatformOverride = TargetPlatform.android;
      final calls = <MethodCall>[];
      messenger.setMockMethodCallHandler(channel, (call) async {
        calls.add(call);
        return switch (call.method) {
          'canDrawOverlays' => true,
          'startBubble' => true,
          _ => null,
        };
      });

      expect(await BubbleService.instance.canDrawOverlays(), isTrue);
      await BubbleService.instance.requestOverlayPermission();
      expect(await BubbleService.instance.startBubble(), isTrue);
      await BubbleService.instance.stopBubble();

      expect(calls.map((call) => call.method), [
        'canDrawOverlays',
        'requestOverlayPermission',
        'startBubble',
        'stopBubble',
      ]);
    },
  );

  test('unsupported platforms never claim a native overlay started', () async {
    debugDefaultTargetPlatformOverride = TargetPlatform.linux;

    expect(await BubbleService.instance.canDrawOverlays(), isFalse);
    expect(await BubbleService.instance.startBubble(), isFalse);
  });

  test('a missing native implementation fails honestly', () async {
    debugDefaultTargetPlatformOverride = TargetPlatform.android;
    messenger.setMockMethodCallHandler(channel, null);

    expect(await BubbleService.instance.canDrawOverlays(), isFalse);
    expect(await BubbleService.instance.startBubble(), isFalse);
  });
}
