import 'package:connectivity_plus/connectivity_plus.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/features/home/providers/connectivity_provider.dart';
import 'package:notees/features/home/providers/sync_status_provider.dart';
import 'package:notees/shared/widgets/offline_banner.dart';
import 'package:notees/shared/widgets/responsive_banner_content.dart';
import 'package:notees/shared/widgets/sync_status.dart';
import 'package:provider/provider.dart';

class _OfflineConnectivity implements Connectivity {
  @override
  Future<List<ConnectivityResult>> checkConnectivity() async => [
    ConnectivityResult.none,
  ];

  @override
  Stream<List<ConnectivityResult>> get onConnectivityChanged =>
      Stream.value(const [ConnectivityResult.none]);
}

void main() {
  testWidgets('offline banner collapses without a narrow-row overflow', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(390, 844);
    tester.view.devicePixelRatio = 1;
    addTearDown(() {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
    });
    final connectivity = ConnectivityProvider(_OfflineConnectivity());
    addTearDown(connectivity.dispose);

    for (final width in [310.0, 0.0]) {
      await tester.pumpWidget(
        ChangeNotifierProvider.value(
          value: connectivity,
          child: MaterialApp(
            home: Center(
              child: SizedBox(
                width: width,
                child: const OfflineBanner(child: SizedBox.expand()),
              ),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(tester.takeException(), isNull, reason: 'width $width');
    }
  });

  testWidgets('banner actions wrap at phone width and collapse safely', (
    tester,
  ) async {
    for (final width in [310.0, 0.0]) {
      await tester.pumpWidget(
        MaterialApp(
          home: Center(
            child: SizedBox(
              width: width,
              child: ResponsiveBannerContent(
                icon: Icons.error_outline,
                message: 'A reasonably long synchronization failure message',
                color: Colors.black,
                actions: [
                  TextButton(onPressed: () {}, child: const Text('Retry')),
                  IconButton(onPressed: () {}, icon: const Icon(Icons.close)),
                ],
              ),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(tester.takeException(), isNull, reason: 'width $width');
    }
  });

  testWidgets('sync error banner fits and collapses with real error state', (
    tester,
  ) async {
    final status = SyncStatusProvider()..syncFailed(
      'a reasonably long synchronization failure message',
    );
    addTearDown(status.dispose);
    for (final width in [310.0, 0.0]) {
      await tester.pumpWidget(
        ChangeNotifierProvider.value(
          value: status,
          child: MaterialApp(
            home: Center(
              child: SizedBox(
                width: width,
                child: const SyncErrorBanner(),
              ),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(tester.takeException(), isNull, reason: 'width $width');
    }
  });
}
