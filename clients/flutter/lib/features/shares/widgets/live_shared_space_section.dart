import 'dart:async';

import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';

import '../../../data/repositories/shared_space_repository.dart';
import '../../../domain/services/shared_space_runtime.dart';
import '../../../shared/widgets/fleet_card.dart';

class LiveSharedSpaceSection extends StatefulWidget {
  const LiveSharedSpaceSection({
    super.key,
    required this.runtime,
    required this.nodeUuid,
    required this.onOpenTarget,
  });

  final SharedSpaceRuntime runtime;
  final String nodeUuid;
  final Future<void> Function(String sharedWorkspaceId) onOpenTarget;

  @override
  State<LiveSharedSpaceSection> createState() => _LiveSharedSpaceSectionState();
}

class _LiveSharedSpaceSectionState extends State<LiveSharedSpaceSection> {
  var _mode = 'read';
  var _busy = false;
  var _refreshing = true;
  String? _error;

  @override
  void initState() {
    super.initState();
    unawaited(_refresh());
  }

  Future<void> _refresh() async {
    try {
      await widget.runtime.refresh();
      if (mounted) setState(() => _error = null);
    } catch (error) {
      if (mounted) setState(() => _error = '$error');
    } finally {
      if (mounted) setState(() => _refreshing = false);
    }
  }

  Future<void> _run(Future<void> Function() action) async {
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await action();
    } catch (error) {
      if (mounted) setState(() => _error = '$error');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _create() => _run(() async {
    await widget.runtime.create(widget.nodeUuid, _mode);
  });

  Future<void> _revoke(SharedSpaceRecord record) async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: const Text('Revoke shared space?'),
        content: const Text(
          'Mirroring stops for every client. The independent target workspace and its content remain available.',
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: const Text('Keep sharing'),
          ),
          FilledButton(
            onPressed: () => Navigator.of(dialogContext).pop(true),
            child: const Text('Revoke'),
          ),
        ],
      ),
    );
    if (confirmed != true || !mounted) return;
    await _run(() => widget.runtime.revoke(record.id));
  }

  @override
  Widget build(BuildContext context) {
    return AnimatedBuilder(
      animation: widget.runtime,
      builder: (context, _) {
        final records = [
          for (final record in widget.runtime.spaces)
            if (record.rootNodeId == widget.nodeUuid &&
                record.revokedAt == null)
              record,
        ];
        return Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text(
              'Live shared space',
              style: Theme.of(context).textTheme.titleSmall,
            ),
            const SizedBox(height: 4),
            Text(
              'Mirror this subtree into an independently encrypted workspace. Recipients never receive the source workspace or its key.',
              style: Theme.of(context).textTheme.bodySmall?.copyWith(
                color: Theme.of(context).colorScheme.onSurfaceVariant,
              ),
            ),
            const SizedBox(height: 12),
            if (_refreshing) const LinearProgressIndicator(),
            if (records.isEmpty && !_refreshing)
              FleetCard(
                child: Padding(
                  padding: const EdgeInsets.all(16),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      DropdownButtonFormField<String>(
                        key: const ValueKey('shared-space-mode'),
                        initialValue: _mode,
                        decoration: const InputDecoration(
                          labelText: 'Collaboration mode',
                        ),
                        items: const [
                          DropdownMenuItem(
                            value: 'read',
                            child: Text('Reader'),
                          ),
                          DropdownMenuItem(
                            value: 'read-write',
                            child: Text('Editor'),
                          ),
                        ],
                        onChanged: _busy
                            ? null
                            : (value) =>
                                  setState(() => _mode = value ?? 'read'),
                      ),
                      const SizedBox(height: 12),
                      Text(
                        _mode == 'read-write'
                            ? 'Changes mirror in both directions while a leader is online.'
                            : 'Source changes mirror to the target. Target edits stay local to the target.',
                        style: Theme.of(context).textTheme.bodySmall,
                      ),
                      const SizedBox(height: 16),
                      FilledButton.icon(
                        onPressed: _busy ? null : _create,
                        icon: _busy
                            ? const SizedBox(
                                width: 18,
                                height: 18,
                                child: CircularProgressIndicator(
                                  strokeWidth: 2,
                                ),
                              )
                            : Icon(MdiIcons.accountMultiplePlusOutline),
                        label: Text(
                          _busy ? 'Creating…' : 'Create shared space',
                        ),
                      ),
                    ],
                  ),
                ),
              ),
            for (final record in records)
              Padding(
                padding: const EdgeInsets.only(bottom: 8),
                child: _SharedSpaceCard(
                  record: record,
                  status: widget.runtime.status(record.id),
                  busy: _busy,
                  onOpen: () =>
                      _run(() => widget.onOpenTarget(record.sharedWorkspaceId)),
                  onRevoke: () => _revoke(record),
                ),
              ),
            if (_error != null)
              Semantics(
                liveRegion: true,
                child: Text(
                  _error!,
                  style: TextStyle(color: Theme.of(context).colorScheme.error),
                ),
              ),
          ],
        );
      },
    );
  }
}

class _SharedSpaceCard extends StatelessWidget {
  const _SharedSpaceCard({
    required this.record,
    required this.status,
    required this.busy,
    required this.onOpen,
    required this.onRevoke,
  });

  final SharedSpaceRecord record;
  final SharedSpaceMirrorStatus? status;
  final bool busy;
  final VoidCallback onOpen;
  final VoidCallback onRevoke;

  @override
  Widget build(BuildContext context) {
    final leader = status?.leader == true;
    final rejected = status?.rejected ?? const [];
    final mode = status?.mode == 'read-write' ? 'Editor' : 'Reader';
    return FleetCard(
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              'Independent target workspace',
              style: Theme.of(context).textTheme.titleSmall,
            ),
            const SizedBox(height: 4),
            Text('$mode · ${leader ? 'Leading live mirror' : 'Following'}'),
            if (status?.lastError != null)
              Padding(
                padding: const EdgeInsets.only(top: 4),
                child: Text(
                  status!.lastError!,
                  style: TextStyle(color: Theme.of(context).colorScheme.error),
                ),
              ),
            if (rejected.isNotEmpty)
              Padding(
                padding: const EdgeInsets.only(top: 4),
                child: Text(
                  '${rejected.length} rejected input${rejected.length == 1 ? '' : 's'} · ${rejected.first.message}',
                  style: Theme.of(context).textTheme.bodySmall,
                ),
              ),
            const SizedBox(height: 8),
            Wrap(
              spacing: 4,
              children: [
                TextButton.icon(
                  style: TextButton.styleFrom(minimumSize: const Size(48, 48)),
                  onPressed: busy ? null : onOpen,
                  icon: Icon(MdiIcons.openInNew, size: 18),
                  label: const Text('Open target'),
                ),
                TextButton.icon(
                  style: TextButton.styleFrom(minimumSize: const Size(48, 48)),
                  onPressed: busy ? null : onRevoke,
                  icon: Icon(MdiIcons.linkVariantOff, size: 18),
                  label: const Text('Revoke'),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}
