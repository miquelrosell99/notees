import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';

import 'package:notees/core/utils/node_icon.dart';
import 'package:notees/shared/widgets/fleet_card.dart';
import '../services/peek_stack_controller.dart';
import 'peek_node_body.dart';

enum PeekCardMenuAction {
  openMain,
  close,
  closeOthers,
  closeAll,
  collapseOthers,
  collapseAll,
  expandAll,
}

class PeekCard extends StatelessWidget {
  const PeekCard({
    super.key,
    required this.model,
    required this.collapsed,
    required this.onToggleCollapsed,
    required this.onOpenMain,
    required this.onMenuAction,
    this.storeChanges,
  });

  final PeekCardModel model;
  final bool collapsed;
  final VoidCallback onToggleCollapsed;
  final VoidCallback onOpenMain;
  final ValueChanged<PeekCardMenuAction> onMenuAction;
  final Stream<void>? storeChanges;

  void _showActions(BuildContext context) {
    showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      builder: (sheetContext) => SafeArea(
        child: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              ListTile(
                leading: Icon(MdiIcons.openInApp),
                title: const Text('Open in main view'),
                onTap: () {
                  Navigator.of(sheetContext).pop();
                  onOpenMain();
                },
              ),
              const Divider(height: 1),
              ListTile(
                leading: Icon(MdiIcons.close),
                title: const Text('Close'),
                onTap: () {
                  Navigator.of(sheetContext).pop();
                  onMenuAction(PeekCardMenuAction.close);
                },
              ),
              ListTile(
                leading: Icon(MdiIcons.closeBoxMultipleOutline),
                title: const Text('Close other nodes'),
                onTap: () {
                  Navigator.of(sheetContext).pop();
                  onMenuAction(PeekCardMenuAction.closeOthers);
                },
              ),
              ListTile(
                leading: Icon(MdiIcons.deleteSweepOutline),
                title: const Text('Close all'),
                onTap: () {
                  Navigator.of(sheetContext).pop();
                  onMenuAction(PeekCardMenuAction.closeAll);
                },
              ),
              const Divider(height: 1),
              ListTile(
                leading: Icon(
                  collapsed ? MdiIcons.chevronDown : MdiIcons.chevronRight,
                ),
                title: Text(collapsed ? 'Expand card' : 'Collapse card'),
                onTap: () {
                  Navigator.of(sheetContext).pop();
                  onToggleCollapsed();
                },
              ),
              ListTile(
                leading: Icon(MdiIcons.unfoldLessHorizontal),
                title: const Text('Collapse other cards'),
                onTap: () {
                  Navigator.of(sheetContext).pop();
                  onMenuAction(PeekCardMenuAction.collapseOthers);
                },
              ),
              ListTile(
                leading: Icon(MdiIcons.unfoldLessHorizontal),
                title: const Text('Collapse all'),
                onTap: () {
                  Navigator.of(sheetContext).pop();
                  onMenuAction(PeekCardMenuAction.collapseAll);
                },
              ),
              ListTile(
                leading: Icon(MdiIcons.unfoldMoreHorizontal),
                title: const Text('Expand all'),
                onTap: () {
                  Navigator.of(sheetContext).pop();
                  onMenuAction(PeekCardMenuAction.expandAll);
                },
              ),
            ],
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return FleetCard(
      padding: EdgeInsets.zero,
      margin: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          ConstrainedBox(
            constraints: const BoxConstraints(minHeight: 48),
            child: Row(
              children: [
                IconButton(
                  constraints: const BoxConstraints.tightFor(
                    width: 48,
                    height: 48,
                  ),
                  tooltip: collapsed
                      ? 'Expand ${model.title}'
                      : 'Collapse ${model.title}',
                  onPressed: onToggleCollapsed,
                  icon: Icon(
                    collapsed ? MdiIcons.chevronRight : MdiIcons.chevronDown,
                    size: 20,
                    color: colors.onSurfaceVariant,
                  ),
                ),
                NodeIcon(
                  iconField: model.icon,
                  size: 16,
                  fallbackIcon: MdiIcons.noteTextOutline,
                  fallbackColor: colors.onSurfaceVariant,
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    model.title,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: Theme.of(context).textTheme.bodyMedium?.copyWith(
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
                IconButton(
                  constraints: const BoxConstraints.tightFor(
                    width: 48,
                    height: 48,
                  ),
                  tooltip: 'Actions for ${model.title}',
                  onPressed: () => _showActions(context),
                  icon: Icon(MdiIcons.dotsVertical, size: 20),
                ),
                IconButton(
                  constraints: const BoxConstraints.tightFor(
                    width: 48,
                    height: 48,
                  ),
                  tooltip: 'Close ${model.title}',
                  onPressed: () => onMenuAction(PeekCardMenuAction.close),
                  icon: Icon(MdiIcons.close, size: 18),
                ),
              ],
            ),
          ),
          if (!collapsed) ...[
            Divider(height: 1, color: colors.outline.withAlpha(26)),
            Padding(
              padding: const EdgeInsets.fromLTRB(12, 10, 12, 12),
              child: PeekNodeBody(
                nodeUuid: model.uuid,
                storeChanges: storeChanges,
              ),
            ),
          ],
        ],
      ),
    );
  }
}
