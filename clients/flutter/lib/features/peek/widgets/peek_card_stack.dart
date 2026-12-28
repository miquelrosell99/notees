import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../services/peek_launcher.dart';
import '../services/peek_stack_controller.dart';
import 'peek_card.dart';

class PeekCardStack extends StatelessWidget {
  const PeekCardStack({
    super.key,
    required this.navContext,
    this.beforeOpenInMain,
    this.scrollController,
    this.padding = const EdgeInsets.symmetric(vertical: 4),
    this.storeChanges,
  });

  final BuildContext navContext;
  final VoidCallback? beforeOpenInMain;
  final ScrollController? scrollController;
  final EdgeInsetsGeometry padding;
  final Stream<void>? storeChanges;

  @override
  Widget build(BuildContext context) {
    final controller = context.watch<PeekStackController>();
    final cards = controller.cards;
    return ListView.builder(
      controller: scrollController,
      padding: padding,
      itemCount: cards.length,
      itemBuilder: (context, index) {
        final model = cards[index];
        return KeyedSubtree(
          key: ValueKey(model.uuid),
          child: PeekCard(
            model: model,
            collapsed: controller.state.isCollapsed(model.uuid),
            storeChanges: storeChanges,
            onToggleCollapsed: () => controller.toggleCollapsed(model.uuid),
            onOpenMain: () => _openMain(model.uuid),
            onMenuAction: (action) =>
                _handleMenu(controller, model.uuid, action),
          ),
        );
      },
    );
  }

  void _openMain(String uuid) {
    PeekLauncher.openInMainView(
      navContext,
      uuid,
      beforeNavigate: beforeOpenInMain,
    );
  }

  void _handleMenu(
    PeekStackController controller,
    String uuid,
    PeekCardMenuAction action,
  ) {
    switch (action) {
      case PeekCardMenuAction.openMain:
        return;
      case PeekCardMenuAction.close:
        controller.close(uuid);
      case PeekCardMenuAction.closeOthers:
        controller.closeOthers(uuid);
      case PeekCardMenuAction.closeAll:
        controller.closeAll();
      case PeekCardMenuAction.collapseOthers:
        controller.collapseOthers(uuid);
      case PeekCardMenuAction.collapseAll:
        controller.collapseAll();
      case PeekCardMenuAction.expandAll:
        controller.expandAll();
    }
  }
}
