import 'package:intl/intl.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';

import '../../../data/models/node.dart';
import 'page_context_section.dart';

String activityTimeLabel(String? iso, {DateTime? now}) {
  if (iso == null || iso.isEmpty) return '';
  final timestamp = DateTime.tryParse(iso);
  if (timestamp == null) return '';
  final difference = (now ?? DateTime.now()).difference(timestamp);
  if (difference.isNegative || difference.inMinutes < 1) return 'Just now';
  if (difference.inHours < 1) return '${difference.inMinutes}m ago';
  if (difference.inHours < 24) return '${difference.inHours}h ago';
  if (difference.inDays < 7) return '${difference.inDays}d ago';
  return DateFormat.yMMMd().format(timestamp.toLocal());
}

bool showEditedActivity(Node node) {
  final created = DateTime.tryParse(node.createDate ?? '');
  final updated = DateTime.tryParse(node.updatedDate ?? node.writeDate ?? '');
  return created != null && updated != null && updated.isAfter(created);
}

class ActivitySection extends StatelessWidget {
  const ActivitySection({super.key, required this.node});

  final Node node;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final updated = node.updatedDate ?? node.writeDate;
    return PageContextSection(
      title: 'Activity',
      icon: MdiIcons.history,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          _ActivityRow(label: 'Created', iso: node.createDate),
          if (showEditedActivity(node))
            _ActivityRow(label: 'Edited', iso: updated),
          const SizedBox(height: 4),
          Text(
            "This page's own events; a block's edit time surfaces on its page.",
            style: Theme.of(
              context,
            ).textTheme.bodySmall?.copyWith(color: colors.onSurfaceVariant),
          ),
        ],
      ),
    );
  }
}

class _ActivityRow extends StatelessWidget {
  const _ActivityRow({required this.label, required this.iso});

  final String label;
  final String? iso;

  @override
  Widget build(BuildContext context) {
    final timestamp = iso == null ? null : DateTime.tryParse(iso!);
    final row = ConstrainedBox(
      constraints: const BoxConstraints(minHeight: 48),
      child: Row(
        children: [
          Expanded(
            child: Text(label, style: Theme.of(context).textTheme.bodyMedium),
          ),
          Text(
            activityTimeLabel(iso),
            style: Theme.of(context).textTheme.bodySmall?.copyWith(
              color: Theme.of(context).colorScheme.onSurfaceVariant,
            ),
          ),
        ],
      ),
    );
    if (timestamp == null) return row;
    return Tooltip(
      message: DateFormat.yMMMd().add_jm().format(timestamp.toLocal()),
      child: row,
    );
  }
}
