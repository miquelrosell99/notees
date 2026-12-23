import 'package:material_ui/material_ui.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:provider/provider.dart';

import '../../features/home/providers/connectivity_provider.dart';
import 'responsive_banner_content.dart';

/// Shows a compact "Offline" banner at the top of the screen when the device
/// has no network connectivity.
class OfflineBanner extends StatelessWidget {
  const OfflineBanner({super.key, required this.child});

  final Widget child;

  @override
  Widget build(BuildContext context) {
    final online = context.watch<ConnectivityProvider>().online;

    return Column(
      children: [
        if (online)
          const SizedBox.shrink()
        else
          Container(
            width: double.infinity,
            color: Theme.of(context).colorScheme.errorContainer,
            padding: const EdgeInsets.symmetric(vertical: 6, horizontal: 16),
            child: SafeArea(
              bottom: false,
              child: ResponsiveBannerContent(
                icon: MdiIcons.wifiOff,
                message: 'Offline — quick notes will sync when you reconnect',
                color: Theme.of(context).colorScheme.onErrorContainer,
                textStyle: Theme.of(context).textTheme.bodySmall?.copyWith(
                  color: Theme.of(context).colorScheme.onErrorContainer,
                  fontWeight: FontWeight.w500,
                ),
              ),
            ),
          ),
        Expanded(child: child),
      ],
    );
  }
}
