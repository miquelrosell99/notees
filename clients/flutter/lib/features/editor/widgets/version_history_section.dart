import 'dart:async';

import 'package:flutter/services.dart';
import 'package:intl/intl.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';

import '../../../core/utils/ast_builder.dart';
import '../../../core/utils/ast_stringifier.dart';
import '../../../data/repositories/node_repository.dart';
import '../../../domain/models/node_history_entry.dart';
import 'page_context_section.dart';

const _updateFieldLabels = <String, String>{
  'isEmbedded': 'present as main',
  'icon': 'icon',
  'color': 'color',
  'coverAssetId': 'cover',
  'bannerAssetId': 'banner',
  'aliasedNodeId': 'alias',
  'description': 'description',
  'listStyle': 'list style',
};

String describeNodeHistory(NodeHistoryEntry entry, {String? propertyName}) {
  final payload = entry.payload;
  return switch (entry.opType) {
    'object.create' => 'Created',
    'object.update' => _describeObjectUpdate(entry),
    'object.delete' =>
      payload['permanent'] == true ? 'Deleted permanently' : 'Moved to trash',
    'object.restore' => 'Restored from trash',
    'object.move' => 'Moved',
    'property.set' => 'Set ${propertyName ?? 'property'}',
    'property.unset' => 'Unset ${propertyName ?? 'property'}',
    'class.assign' => 'Added class',
    'class.unassign' => 'Removed class',
    'class.reorder' => 'Reordered classes',
    'tag.assign' => 'Added tag',
    'tag.unassign' => 'Removed tag',
    'asset.attach' => 'Attached asset',
    'asset.detach' => 'Detached asset',
    'object.text.merge' => 'Edited content',
    _ => entry.opType,
  };
}

String _describeObjectUpdate(NodeHistoryEntry entry) {
  if (entry.contentSnapshot != null ||
      entry.payload.containsKey('contentDeltaB64')) {
    return 'Edited content';
  }
  final fields = _updateFieldLabels.keys
      .where(entry.payload.containsKey)
      .map((key) => _updateFieldLabels[key]!)
      .toList();
  return fields.isEmpty ? 'Updated' : 'Updated ${fields.join(', ')}';
}

String historyTimeLabel(DateTime timestamp, {DateTime? now}) {
  final local = timestamp.toLocal();
  final current = (now ?? DateTime.now()).toLocal();
  final difference = current.difference(local);
  if (difference.inMinutes < 1) return 'Just now';
  if (difference.inHours < 1) return '${difference.inMinutes}m ago';
  if (difference.inHours < 24 && local.day == current.day) {
    return '${difference.inHours}h ago';
  }
  final yesterday = current.subtract(const Duration(days: 1));
  if (local.year == yesterday.year &&
      local.month == yesterday.month &&
      local.day == yesterday.day) {
    return 'Yesterday';
  }
  if (difference.inDays < 7) return '${difference.inDays}d ago';
  return DateFormat.yMMMd().format(local);
}

class VersionHistorySection extends StatefulWidget {
  const VersionHistorySection({
    super.key,
    required this.nodeUuid,
    required this.repository,
    this.historyLoader,
    this.onBeforeRestore,
    this.onRestored,
  });

  final String nodeUuid;
  final NodeRepository repository;
  final Future<List<NodeHistoryEntry>> Function(String uuid)? historyLoader;
  final Future<bool> Function()? onBeforeRestore;
  final Future<void> Function()? onRestored;

  @override
  State<VersionHistorySection> createState() => _VersionHistorySectionState();
}

class _VersionHistorySectionState extends State<VersionHistorySection> {
  List<NodeHistoryEntry>? _entries;
  Map<String, String> _propertyNames = const {};
  final Set<int> _openSnapshots = <int>{};
  bool _loading = false;
  int? _restoringSequence;
  String? _error;

  Future<List<NodeHistoryEntry>> _readHistory(String uuid) {
    final loader = widget.historyLoader;
    if (loader != null) return loader(uuid);
    final service = widget.repository.syncService;
    if (service == null) {
      return Future.error(StateError('Local operation archive unavailable'));
    }
    return service.nodeHistory(uuid);
  }

  void _onExpandedChanged(bool expanded) {
    if (expanded && _entries == null && !_loading) unawaited(_loadHistory());
  }

  Future<void> _loadHistory() async {
    if (_loading) return;
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final entries = await _readHistory(widget.nodeUuid);
      final propertyNames = <String, String>{};
      final schemaIds = entries
          .map((entry) => entry.payload['propertySchemaId'])
          .whereType<String>()
          .toSet();
      for (final schemaId in schemaIds) {
        try {
          final schema = await widget.repository.fetchPropertySchemaRow(
            schemaId,
          );
          if (schema != null) propertyNames[schemaId] = schema.name;
        } catch (_) {
          // A missing schema still has an honest generic history label.
        }
      }
      if (!mounted) return;
      setState(() {
        _entries = entries;
        _propertyNames = propertyNames;
      });
    } catch (error) {
      if (mounted) setState(() => _error = error.toString());
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  Future<void> _restore(NodeHistoryEntry entry) async {
    final snapshot = entry.contentSnapshot;
    if (snapshot == null || _restoringSequence != null) return;
    if (widget.onBeforeRestore != null && !await widget.onBeforeRestore!()) {
      return;
    }
    if (!mounted) return;
    HapticFeedback.mediumImpact();
    setState(() => _restoringSequence = entry.sequence);
    try {
      await widget.repository.updateNode(
        widget.nodeUuid,
        name: AstBuilder.serialize(snapshot),
      );
      await widget.onRestored?.call();
      if (!mounted) return;
      await _loadHistory();
      if (!mounted) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(const SnackBar(content: Text('Version restored')));
    } catch (error) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text('Could not restore this version: $error')),
      );
    } finally {
      if (mounted) setState(() => _restoringSequence = null);
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final entries = _entries;
    return PageContextSection(
      title: 'Version history',
      icon: MdiIcons.history,
      onExpandedChanged: _onExpandedChanged,
      child: _error != null
          ? Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Text(
                  'Version history is unavailable: $_error',
                  style: TextStyle(color: colors.error),
                ),
                TextButton.icon(
                  onPressed: _loadHistory,
                  icon: Icon(MdiIcons.refresh),
                  label: const Text('Try again'),
                ),
              ],
            )
          : entries == null
          ? const Padding(
              padding: EdgeInsets.all(16),
              child: Center(child: CircularProgressIndicator()),
            )
          : entries.isEmpty
          ? Text(
              'No edits recorded on this device yet.',
              style: Theme.of(
                context,
              ).textTheme.bodySmall?.copyWith(color: colors.onSurfaceVariant),
            )
          : Column(
              children: entries
                  .map((entry) => _buildEntry(entry, colors))
                  .toList(),
            ),
    );
  }

  Widget _buildEntry(NodeHistoryEntry entry, ColorScheme colors) {
    final snapshot = entry.contentSnapshot;
    final open = _openSnapshots.contains(entry.sequence);
    final description = describeNodeHistory(
      entry,
      propertyName: _propertyNames[entry.payload['propertySchemaId']],
    );
    final timestamp = entry.timestamp.toLocal();
    final line = ConstrainedBox(
      constraints: const BoxConstraints(minHeight: 48),
      child: Row(
        children: [
          if (snapshot != null)
            Icon(
              open ? MdiIcons.chevronDown : MdiIcons.chevronRight,
              size: 18,
              color: colors.onSurfaceVariant,
            )
          else
            const SizedBox(width: 18),
          const SizedBox(width: 8),
          Expanded(
            child: Text(
              description,
              style: Theme.of(context).textTheme.bodyMedium,
            ),
          ),
          const SizedBox(width: 8),
          Tooltip(
            message: DateFormat.yMMMd().add_jm().format(timestamp),
            child: Text(
              historyTimeLabel(timestamp),
              style: Theme.of(
                context,
              ).textTheme.labelSmall?.copyWith(color: colors.onSurfaceVariant),
            ),
          ),
        ],
      ),
    );
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (snapshot != null)
          Semantics(
            button: true,
            expanded: open,
            label: '$description snapshot',
            child: InkWell(
              borderRadius: BorderRadius.circular(12),
              onTap: () => setState(() {
                if (open) {
                  _openSnapshots.remove(entry.sequence);
                } else {
                  _openSnapshots.add(entry.sequence);
                }
              }),
              child: line,
            ),
          )
        else
          line,
        if (snapshot != null && open)
          Container(
            margin: const EdgeInsets.only(left: 26, bottom: 8),
            padding: const EdgeInsets.all(12),
            decoration: BoxDecoration(
              color: colors.surfaceContainerLow,
              borderRadius: BorderRadius.circular(12),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Text(
                  astToPlainText(snapshot).isEmpty
                      ? '(empty)'
                      : astToPlainText(snapshot),
                  style: Theme.of(context).textTheme.bodyMedium,
                ),
                const SizedBox(height: 8),
                OutlinedButton.icon(
                  onPressed: _restoringSequence == null
                      ? () => _restore(entry)
                      : null,
                  icon: _restoringSequence == entry.sequence
                      ? const SizedBox(
                          width: 18,
                          height: 18,
                          child: CircularProgressIndicator(strokeWidth: 2),
                        )
                      : Icon(MdiIcons.restore, size: 18),
                  label: const Text('Restore this version'),
                ),
              ],
            ),
          ),
      ],
    );
  }
}
