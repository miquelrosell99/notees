import 'package:intl/intl.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';

import '../../../data/models/node.dart';
import '../../../domain/services/sync_v2_service.dart';

class UndoHistorySheet extends StatelessWidget {
  const UndoHistorySheet({
    super.key,
    required this.sync,
    required this.onOpenNode,
  });

  final SyncV2Service sync;
  final ValueChanged<String> onOpenNode;

  static void show(
    BuildContext context, {
    required SyncV2Service sync,
    required ValueChanged<String> onOpenNode,
  }) {
    showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      showDragHandle: true,
      builder: (_) => UndoHistorySheet(sync: sync, onOpenNode: onOpenNode),
    );
  }

  @override
  Widget build(BuildContext context) {
    return AnimatedBuilder(
      animation: sync.undoJournal,
      builder: (context, _) {
        final entries = sync.undoJournal.history.reversed.toList();
        return SafeArea(
          child: ConstrainedBox(
            constraints: BoxConstraints(
              maxHeight: MediaQuery.sizeOf(context).height * 0.65,
            ),
            child: ListView(
              shrinkWrap: true,
              padding: const EdgeInsets.fromLTRB(16, 0, 16, 16),
              children: [
                Text('History', style: Theme.of(context).textTheme.titleLarge),
                const SizedBox(height: 8),
                if (entries.isEmpty)
                  const Padding(
                    padding: EdgeInsets.all(16),
                    child: Text(
                      'Nothing to undo yet — edits you make land here.',
                    ),
                  )
                else
                  for (final entry in entries)
                    FutureBuilder<Object?>(
                      future: entry.affectedNodeIds.isEmpty
                          ? Future<Object?>.value(true)
                          : () async {
                              final id = entry.affectedNodeIds.first;
                              final node = await sync.getCachedNode(id);
                              if (node != null) return node;
                              return sync.cache.getPropertySchemaRow(id);
                            }(),
                      builder: (context, snapshot) {
                        final available = snapshot.data != null;
                        final node = snapshot.data is Node
                            ? snapshot.data as Node
                            : null;
                        return ListTile(
                          enabled: available,
                          leading: Icon(MdiIcons.undoVariant),
                          title: Text('Undo ${entry.verb}'),
                          subtitle: Text(
                            available
                                ? DateFormat.Hm().format(entry.at)
                                : 'The affected node no longer exists',
                          ),
                          onTap: node != null
                              ? () {
                                  Navigator.of(context).pop();
                                  onOpenNode(entry.affectedNodeIds.first);
                                }
                              : null,
                        );
                      },
                    ),
                Text(
                  'Ctrl/Cmd+Shift+H · select a row to open its node',
                  style: Theme.of(context).textTheme.bodySmall?.copyWith(
                    color: Theme.of(context).colorScheme.onSurfaceVariant,
                  ),
                ),
              ],
            ),
          ),
        );
      },
    );
  }
}
