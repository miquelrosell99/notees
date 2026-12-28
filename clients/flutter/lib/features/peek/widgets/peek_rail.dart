import 'dart:async';

import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import 'package:notees/shared/widgets/empty_state.dart';
import 'package:notees/shared/widgets/node_picker.dart';
import '../services/peek_stack_controller.dart';
import 'peek_card_stack.dart';

class PeekRail extends StatefulWidget {
  const PeekRail({super.key, this.storeChanges});

  final Stream<void>? storeChanges;

  @override
  State<PeekRail> createState() => _PeekRailState();
}

class _PeekRailState extends State<PeekRail> {
  bool _registered = false;
  PeekStackController? _controller;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _controller = context.read<PeekStackController>();
    final active = ModalRoute.of(context)?.isCurrent ?? true;
    if (active && !_registered) {
      _controller!.registerRailHost();
      _registered = true;
    } else if (!active && _registered) {
      _controller!.unregisterRailHost();
      _registered = false;
    }
  }

  @override
  void activate() {
    super.activate();
    if (mounted) didChangeDependencies();
  }

  @override
  void dispose() {
    if (_registered) {
      _controller?.unregisterRailHost();
      _registered = false;
    }
    super.dispose();
  }

  Future<void> _addNode(BuildContext context) async {
    final picked = await NodePicker.show(context);
    if (!context.mounted || picked == null) return;
    await context.read<PeekStackController>().peek(picked.uuid);
  }

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final controller = context.watch<PeekStackController>();
    return Container(
      width: 320,
      decoration: BoxDecoration(
        color: colors.surface,
        border: Border(left: BorderSide(color: colors.outline.withAlpha(26))),
      ),
      child: SafeArea(
        left: false,
        child: Column(
          children: [
            ConstrainedBox(
              constraints: const BoxConstraints(minHeight: 48),
              child: Row(
                children: [
                  const SizedBox(width: 16),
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
                      style: Theme.of(context).textTheme.labelLarge,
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
                    tooltip: 'Close peek panel',
                    onPressed: () => controller.setPanelOpen(false),
                    icon: Icon(MdiIcons.chevronRight, size: 20),
                  ),
                ],
              ),
            ),
            Expanded(
              child: controller.cards.isEmpty
                  ? EmptyState(
                      icon: MdiIcons.dockRight,
                      title: 'No peeked nodes',
                      subtitle:
                          'Shift+click a link or class pill, or use Add, to keep a reference open beside your work.',
                    )
                  : PeekCardStack(
                      navContext: context,
                      storeChanges: widget.storeChanges,
                    ),
            ),
          ],
        ),
      ),
    );
  }
}
