import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/native/intent_receiver.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  const channel = MethodChannel('com.notees.notees/intents');
  final messenger =
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;

  tearDown(() {
    messenger.setMockMethodCallHandler(channel, null);
    IntentReceiver.instance.debugResetForTests();
    debugDefaultTargetPlatformOverride = null;
  });

  test(
    'empty native pending-share answers never open a blank capture',
    () async {
      debugDefaultTargetPlatformOverride = TargetPlatform.android;
      messenger.setMockMethodCallHandler(channel, (call) async {
        if (call.method == 'getPendingShare') return <dynamic, dynamic>{};
        return null;
      });
      final received = <SharePayload>[];
      final subscription = IntentReceiver.instance.onShare.listen(received.add);
      addTearDown(subscription.cancel);

      await IntentReceiver.instance.initialize();

      expect(received, isEmpty);
      expect(IntentReceiver.instance.pendingShare, isNull);
    },
  );

  test(
    'pending text survives until the authenticated listener consumes it',
    () async {
      debugDefaultTargetPlatformOverride = TargetPlatform.android;
      messenger.setMockMethodCallHandler(channel, (call) async {
        if (call.method == 'getPendingShare') {
          return <String, String>{'text': 'Captured before sign in'};
        }
        return null;
      });

      await IntentReceiver.instance.initialize();

      expect(
        IntentReceiver.instance.pendingShare?.text,
        'Captured before sign in',
      );
      IntentReceiver.instance.clearPendingShare();
      expect(IntentReceiver.instance.pendingShare, isNull);
    },
  );

  test('share payloads retain every image and legacy single-image maps', () {
    final multiple = SharePayload.fromMap({
      'imagePaths': ['/tmp/one.jpg', '/tmp/two.jpg'],
    });
    final legacy = SharePayload.fromMap({'imagePath': '/tmp/legacy.jpg'});

    expect(multiple.imagePaths, ['/tmp/one.jpg', '/tmp/two.jpg']);
    expect(multiple.imagePath, '/tmp/one.jpg');
    expect(multiple.hasContent, isTrue);
    expect(multiple.toMap()['imagePaths'], ['/tmp/one.jpg', '/tmp/two.jpg']);
    expect(legacy.imagePaths, ['/tmp/legacy.jpg']);
    expect(const SharePayload().hasContent, isFalse);
  });
}
