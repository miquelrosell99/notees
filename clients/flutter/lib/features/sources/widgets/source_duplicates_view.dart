import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';

import '../../../domain/services/node_merge_service.dart';
import '../../../domain/services/source_duplicates.dart';
import '../../../shared/widgets/empty_state.dart';
import '../../../shared/widgets/fleet_card.dart';

typedef SourceMergeLauncher = Future<void> Function(SourceDuplicateGroup group);
typedef SourceMergePreview =
    Future<MergePlan> Function(String sourceId, String targetId);
typedef SourceMergeApply = Future<void> Function(MergePlan plan);

class SourceDuplicatesView extends StatelessWidget {
  const SourceDuplicatesView({
    super.key,
    required this.groups,
    required this.onMerge,
  });

  final List<SourceDuplicateGroup> groups;
  final SourceMergeLauncher onMerge;

  @override
  Widget build(BuildContext context) {
    if (groups.isEmpty) {
      return EmptyState(
        icon: MdiIcons.contentDuplicate,
        title: 'No duplicates',
        subtitle:
            'No two sources share a DOI, ISBN, citekey, or a similar title.',
      );
    }
    return ListView(
      shrinkWrap: true,
      physics: const NeverScrollableScrollPhysics(),
      children: [
        for (final group in groups)
          Padding(
            padding: const EdgeInsets.only(bottom: 12),
            child: _DuplicateGroupCard(group: group, onMerge: onMerge),
          ),
      ],
    );
  }
}

class _DuplicateGroupCard extends StatelessWidget {
  const _DuplicateGroupCard({required this.group, required this.onMerge});

  final SourceDuplicateGroup group;
  final SourceMergeLauncher onMerge;

  @override
  Widget build(BuildContext context) {
    final basis = group.basis;
    return FleetCard(
      child: Padding(
        padding: const EdgeInsets.all(14),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Wrap(
              spacing: 10,
              runSpacing: 8,
              crossAxisAlignment: WrapCrossAlignment.center,
              children: [
                Text(
                  basis.label,
                  style: Theme.of(context).textTheme.titleSmall,
                ),
                if (basis.detail != null)
                  Text(
                    basis.detail!,
                    style: Theme.of(context).textTheme.bodySmall,
                  ),
                Text(
                  '${group.members.length} sources',
                  style: Theme.of(context).textTheme.labelMedium,
                ),
                FilledButton.tonalIcon(
                  key: ValueKey('merge-group-${group.members.first.id}'),
                  onPressed: () => onMerge(group),
                  icon: Icon(MdiIcons.callMerge, size: 18),
                  label: const Text('Merge'),
                ),
              ],
            ),
            const SizedBox(height: 8),
            for (final source in group.members)
              ListTile(
                key: ValueKey('duplicate-${source.id}'),
                contentPadding: EdgeInsets.zero,
                title: Text(source.title),
                subtitle: Text(
                  [
                    if (source.authorsText.isNotEmpty) source.authorsText,
                    if (source.year != null) '${source.year}',
                    if (source.citekey.isNotEmpty) source.citekey,
                    if (source.doi.isNotEmpty) source.doi,
                  ].join(' · '),
                ),
              ),
          ],
        ),
      ),
    );
  }
}

class SourceMergeSheet extends StatefulWidget {
  const SourceMergeSheet({
    super.key,
    required this.group,
    required this.preview,
    required this.apply,
  });

  final SourceDuplicateGroup group;
  final SourceMergePreview preview;
  final SourceMergeApply apply;

  @override
  State<SourceMergeSheet> createState() => _SourceMergeSheetState();
}

class _SourceMergeSheetState extends State<SourceMergeSheet> {
  late String _targetId = widget.group.members.first.id;
  List<MergePlan>? _previews;
  String? _error;
  bool _busy = false;

  @override
  void initState() {
    super.initState();
    _plan();
  }

  Future<void> _plan() async {
    setState(() {
      _previews = null;
      _error = null;
    });
    try {
      final previews = <MergePlan>[];
      for (final source in widget.group.members) {
        if (source.id != _targetId) {
          previews.add(await widget.preview(source.id, _targetId));
        }
      }
      if (mounted) setState(() => _previews = previews);
    } catch (error) {
      if (mounted) setState(() => _error = error.toString());
    }
  }

  Future<void> _confirm() async {
    final previews = _previews;
    final target = widget.group.members
        .where((source) => source.id == _targetId)
        .first;
    if (previews == null || _busy) return;
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: const Text('Merge duplicates?'),
        content: Text(
          'Merge ${previews.length} ${previews.length == 1 ? 'source' : 'sources'} into “${target.title}” and send ${previews.length == 1 ? 'it' : 'them'} to the trash?',
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: const Text('Cancel'),
          ),
          FilledButton(
            key: const ValueKey('merge-confirm'),
            onPressed: () => Navigator.of(dialogContext).pop(true),
            child: const Text('Merge'),
          ),
        ],
      ),
    );
    if (confirmed != true || !mounted) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      for (final preview in previews) {
        await widget.apply(preview);
      }
      if (mounted) Navigator.of(context).pop(true);
    } catch (error) {
      if (mounted) {
        setState(() {
          _error = error.toString();
          _busy = false;
        });
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final previews = _previews;
    final summary = previews == null ? null : _summarize(previews);
    return SafeArea(
      child: SingleChildScrollView(
        padding: EdgeInsets.fromLTRB(
          20,
          8,
          20,
          20 + MediaQuery.of(context).viewInsets.bottom,
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text(
              'Merge ${widget.group.members.length} duplicates',
              style: Theme.of(context).textTheme.titleLarge,
            ),
            const SizedBox(height: 8),
            const Text(
              'Children, classes, properties, and links move into the kept source, filling only empty fields. Merged copies go to the trash.',
            ),
            const SizedBox(height: 16),
            DropdownButtonFormField<String>(
              key: const ValueKey('merge-target'),
              initialValue: _targetId,
              decoration: const InputDecoration(labelText: 'Keep'),
              items: [
                for (final source in widget.group.members)
                  DropdownMenuItem(value: source.id, child: Text(source.title)),
              ],
              onChanged: _busy
                  ? null
                  : (value) {
                      if (value != null) {
                        setState(() => _targetId = value);
                        _plan();
                      }
                    },
            ),
            if (summary != null) ...[
              const SizedBox(height: 16),
              Text(
                summary.line,
                key: const ValueKey('merge-summary'),
                style: Theme.of(context).textTheme.bodyMedium,
              ),
            ] else if (_error == null) ...[
              const SizedBox(height: 16),
              const Center(child: CircularProgressIndicator()),
            ],
            if (_error != null) ...[
              const SizedBox(height: 12),
              Text(
                _error!,
                style: Theme.of(context).textTheme.bodySmall?.copyWith(
                  color: Theme.of(context).colorScheme.error,
                ),
              ),
            ],
            const SizedBox(height: 20),
            Row(
              mainAxisAlignment: MainAxisAlignment.end,
              children: [
                TextButton(
                  onPressed: _busy ? null : () => Navigator.of(context).pop(),
                  child: const Text('Cancel'),
                ),
                const SizedBox(width: 8),
                FilledButton.icon(
                  key: const ValueKey('merge-preview-confirm'),
                  onPressed: previews == null || _busy ? null : _confirm,
                  icon: _busy
                      ? const SizedBox(
                          width: 16,
                          height: 16,
                          child: CircularProgressIndicator(strokeWidth: 2),
                        )
                      : Icon(MdiIcons.callMerge, size: 18),
                  label: const Text('Merge'),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}

MergePlanSummary _summarize(List<MergePlan> previews) {
  final summary = MergePlanSummary();
  for (final preview in previews) {
    summary.add(preview.summary);
  }
  return summary;
}
