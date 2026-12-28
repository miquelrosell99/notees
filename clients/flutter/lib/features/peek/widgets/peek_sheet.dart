import 'dart:async';

import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import 'package:notees/shared/widgets/node_picker.dart';
import '../services/peek_stack_controller.dart';
import 'peek_card_stack.dart';

class PeekSheet {
  PeekSheet._();

  static bool _bodyMounted = false;

  static Future<void> show(BuildContext context) async {
    if (_bodyMounted) return;
    final navContext = context;
    await showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      useSafeArea: true,
      showDragHandle: true,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(28)),
      ),
      builder: (sheetContext) {
        return _PeekSheetBody(
          navContext: navContext,
          beforeOpenInMain: () {
            if (Navigator.of(sheetContext).canPop()) {
              Navigator.of(sheetContext).pop();
            }
          },
        );
      },
    );
  }
}

class _PeekSheetBody extends StatefulWidget {
  const _PeekSheetBody({
    required this.navContext,
    required this.beforeOpenInMain,
  });

  final BuildContext navContext;
  final VoidCallback beforeOpenInMain;

  @override
  State<_PeekSheetBody> createState() => _PeekSheetBodyState();
}

class _PeekSheetBodyState extends State<_PeekSheetBody> {
  @override
  void initState() {
    super.initState();
    PeekSheet._bodyMounted = true;
  }

  @override
  void dispose() {
    PeekSheet._bodyMounted = false;
    super.dispose();
  }

  Future<void> _addNode(BuildContext context) async {
    final picked = await NodePicker.show(context);
    if (!context.mounted || picked == null) return;
    await context.read<PeekStackController>().peek(picked.uuid);
  }

  @override
  Widget build(BuildContext context) {
    final controller = context.watch<PeekStackController>();
    final colors = Theme.of(context).colorScheme;
    return DraggableScrollableSheet(
      expand: false,
      initialChildSize: 0.62,
      minChildSize: 0.35,
      maxChildSize: 0.94,
      snap: true,
      snapSizes: const [0.62, 0.94],
      builder: (context, scrollController) {
        return Padding(
          padding: EdgeInsets.only(
            bottom: MediaQuery.viewInsetsOf(context).bottom,
          ),
          child: Column(
            children: [
              ConstrainedBox(
                constraints: const BoxConstraints(minHeight: 48),
                child: Row(
                  children: [
                    const SizedBox(width: 20),
                    Icon(
                      MdiIcons.dockRight,
                      size: 18,
                      color: colors.onSurfaceVariant,
                    ),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Text(
                        'Peek · ${controller.cardCount}',
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: Theme.of(context).textTheme.titleSmall,
                      ),
                    ),
                    IconButton(
                      constraints: const BoxConstraints.tightFor(
                        width: 48,
                        height: 48,
                      ),
                      tooltip: 'Add node to peek',
                      onPressed: () => unawaited(_addNode(context)),
                      icon: Icon(MdiIcons.plus, size: 20),
                    ),
                    if (controller.hasCards)
                      IconButton(
                        constraints: const BoxConstraints.tightFor(
                          width: 48,
                          height: 48,
                        ),
                        tooltip: 'Clear all peeked nodes',
                        onPressed: controller.closeAll,
                        icon: Icon(MdiIcons.closeBoxMultipleOutline, size: 20),
                      ),
                    IconButton(
                      constraints: const BoxConstraints.tightFor(
                        width: 48,
                        height: 48,
                      ),
                      tooltip: 'Close peek',
                      onPressed: () => Navigator.of(context).pop(),
                      icon: Icon(MdiIcons.chevronDown, size: 22),
                    ),
                  ],
                ),
              ),
              Expanded(
                child: controller.cards.isEmpty
                    ? Center(
                        child: Text(
                          'Peek a link or class to keep it here.',
                          style: Theme.of(context).textTheme.bodyMedium
                              ?.copyWith(color: colors.onSurfaceVariant),
                        ),
                      )
                    : PeekCardStack(
                        navContext: widget.navContext,
                        beforeOpenInMain: widget.beforeOpenInMain,
                        scrollController: scrollController,
                        storeChanges: controller.storeChangesForWidgets,
                      ),
              ),
            ],
          ),
        );
      },
    );
  }
}
