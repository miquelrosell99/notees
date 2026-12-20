import 'dart:async';
import 'dart:convert';

import 'package:intl/intl.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';

import '../../../data/models/property.dart';
import '../../../domain/models/node_history_entry.dart';
import '../../../domain/services/sync_v2_service.dart';
import '../../home/providers/open_nodes_provider.dart';

typedef PropertyHistoryLoader =
    Future<List<NodeHistoryEntry>> Function(String nodeUuid, String schemaId);

String propertyHistoryValuePreview(NodeHistoryEntry entry) {
  if (!entry.payload.containsKey('value')) return '';
  final raw = jsonEncode(entry.payload['value']);
  return raw.length > 80 ? '${raw.substring(0, 77)}…' : raw;
}

String propertyHistoryOpLabel(NodeHistoryEntry entry) =>
    switch (entry.opType) {
      'property.set' => 'set',
      'property.unset' => 'unset',
      'property.empty' => 'empty',
      'property.assign' => 'assign',
      'property.unassign' => 'unassign',
      _ => entry.opType,
    };

class PropertyHistorySheet extends StatefulWidget {
  const PropertyHistorySheet({
    super.key,
    required this.nodeUuid,
    required this.property,
    this.sync,
    this.historyLoader,
  });

  final String nodeUuid;
  final Property property;
  final SyncV2Service? sync;
  final PropertyHistoryLoader? historyLoader;

  static void show(
    BuildContext context, {
    required String nodeUuid,
    required Property property,
    required SyncV2Service sync,
  }) {
    showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      showDragHandle: true,
      builder: (_) => PropertyHistorySheet(
        nodeUuid: nodeUuid,
        property: property,
        sync: sync,
      ),
    );
  }

  @override
  State<PropertyHistorySheet> createState() => _PropertyHistorySheetState();
}

class _PropertyHistorySheetState extends State<PropertyHistorySheet> {
  List<NodeHistoryEntry>? _entries;
  String? _error;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  Future<void> _load() async {
    setState(() {
      _entries = null;
      _error = null;
    });
    try {
      final loader = widget.historyLoader;
      final sync = widget.sync;
      if (loader == null && sync == null) {
        throw StateError('Local operation archive unavailable');
      }
      final entries = loader != null
          ? await loader(widget.nodeUuid, widget.property.uuid)
          : await sync!.propertyHistory(widget.nodeUuid, widget.property.uuid);
      if (mounted) setState(() => _entries = entries);
    } catch (error) {
      if (mounted) setState(() => _error = error.toString());
    }
  }

  @override
  Widget build(BuildContext context) {
    final openNodes = maybeOpenNodes(context);
    final clearance = openNodes == null || openNodes.entries.isEmpty
        ? 0.0
        : openNodes.expanded
        ? 112.0
        : 40.0;
    return SafeArea(
      child: Padding(
        padding: EdgeInsets.only(bottom: clearance),
        child: FractionallySizedBox(
          heightFactor: 0.7,
          child: Column(
            children: [
              ListTile(
                title: Text('Value history — ${widget.property.name}'),
                trailing: IconButton(
                  onPressed: () => Navigator.of(context).pop(),
                  tooltip: 'Close history',
                  icon: Icon(MdiIcons.close),
                ),
              ),
              Expanded(child: _buildBody()),
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildBody() {
    final error = _error;
    final entries = _entries;
    if (error != null) {
      return Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Text('History is unavailable: $error'),
            TextButton.icon(
              onPressed: _load,
              icon: Icon(MdiIcons.refresh),
              label: const Text('Try again'),
            ),
          ],
        ),
      );
    }
    if (entries == null) {
      return const Center(child: CircularProgressIndicator());
    }
    if (entries.isEmpty) {
      return const Center(child: Text('No property writes for this value yet.'));
    }
    return ListView.builder(
      itemCount: entries.length,
      itemBuilder: (context, index) {
        final entry = entries[index];
        final timestamp = entry.timestamp.toLocal();
        final preview = propertyHistoryValuePreview(entry);
        final idx = (entry.payload['idx'] as num?)?.toInt() ?? 0;
        return ListTile(
          key: ValueKey('property-history-${entry.id}'),
          title: Text(propertyHistoryOpLabel(entry)),
          subtitle: Text(
            [
              if (preview.isNotEmpty) preview,
              if (idx != 0) 'slot $idx',
              'actor ${entry.actorId.substring(0, entry.actorId.length < 8 ? entry.actorId.length : 8)}…',
            ].join(' · '),
          ),
          trailing: Tooltip(
            message: DateFormat.yMMMd().add_jm().format(timestamp),
            child: Text(
              DateFormat.yMMMd().format(timestamp),
              style: Theme.of(context).textTheme.labelSmall,
            ),
          ),
        );
      },
    );
  }
}
