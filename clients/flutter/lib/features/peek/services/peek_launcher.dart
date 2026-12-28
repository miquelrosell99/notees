import 'package:material_ui/material_ui.dart';
import 'package:go_router/go_router.dart';
import 'package:provider/provider.dart';

import 'package:notees/core/routing/router.dart';
import 'peek_stack_controller.dart';
import '../widgets/peek_sheet.dart';

class PeekLauncher {
  PeekLauncher._();

  static const double wideRailMinWidth = 840;

  static PeekStackController? watchOf(BuildContext context) {
    try {
      return Provider.of<PeekStackController>(context, listen: true);
    } on ProviderNotFoundException {
      return null;
    }
  }

  static PeekStackController? controllerOf(BuildContext context) {
    try {
      return Provider.of<PeekStackController>(context, listen: false);
    } on ProviderNotFoundException {
      return null;
    }
  }

  static Future<void> peek(BuildContext context, String nodeUuid) async {
    final controller = controllerOf(context);
    if (controller == null || nodeUuid.isEmpty) return;
    await controller.peek(nodeUuid);
    if (!context.mounted) return;
    final wide =
        MediaQuery.sizeOf(context).width >= wideRailMinWidth &&
        controller.hasRailHost;
    if (!wide) {
      await showSheet(context);
    }
  }

  static Future<void> open(BuildContext context) async {
    final controller = controllerOf(context);
    if (controller == null) return;
    final wide =
        MediaQuery.sizeOf(context).width >= wideRailMinWidth &&
        controller.hasRailHost;
    if (wide) {
      controller.togglePanel();
      return;
    }
    await showSheet(context);
  }

  static Future<void> showSheet(BuildContext context) async {
    if (!context.mounted) return;
    await PeekSheet.show(context);
  }

  static void openInMainView(
    BuildContext navContext,
    String nodeUuid, {
    VoidCallback? beforeNavigate,
  }) {
    final controller = controllerOf(navContext);
    final router = GoRouter.of(navContext);
    beforeNavigate?.call();
    controller?.close(nodeUuid);
    final currentNodeUuid = GoRouterState.of(
      navContext,
    ).pathParameters['nodeUuid'];
    if (currentNodeUuid == nodeUuid) return;
    router.push('${Routes.editor}/$nodeUuid');
  }
}
