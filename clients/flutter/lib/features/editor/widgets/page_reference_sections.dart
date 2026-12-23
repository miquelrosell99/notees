import 'package:flutter/services.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';

import '../../../core/utils/node_display_name.dart';
import '../../../core/utils/node_icon.dart';
import '../../../data/models/linked_reference.dart';

typedef LinkedResultLoader = Future<LinkedReferencesResult> Function();
typedef ReferenceListLoader = Future<List<LinkedReference>> Function();
typedef ReferenceCountLoader = Future<int> Function();
typedef ReferenceAction = Future<bool> Function(LinkedReference reference);

class PageReferenceSections extends StatefulWidget {
  const PageReferenceSections({
    super.key,
    required this.nodeUuid,
    required this.isJournal,
    required this.dateFormat,
    required this.refreshKey,
    required this.loadLinked,
    required this.loadBacklinkCount,
    required this.loadUnlinked,
    required this.loadUnlinkedCount,
    required this.onOpenNode,
    required this.onPromote,
    required this.onIgnore,
  });

  final String nodeUuid;
  final bool isJournal;
  final String dateFormat;
  final int refreshKey;
  final LinkedResultLoader loadLinked;
  final ReferenceCountLoader loadBacklinkCount;
  final ReferenceListLoader loadUnlinked;
  final ReferenceCountLoader loadUnlinkedCount;
  final ValueChanged<String> onOpenNode;
  final ReferenceAction onPromote;
  final ReferenceAction onIgnore;

  @override
  State<PageReferenceSections> createState() => _PageReferenceSectionsState();
}

class _PageReferenceSectionsState extends State<PageReferenceSections> {
  LinkedReferencesResult? _linked;
  List<LinkedReference> _unlinked = const [];
  int? _backlinkCount;
  int? _unlinkedCount;
  bool _linkedLoading = true;
  bool _unlinkedLoading = false;
  bool _unlinkedExpanded = false;
  final _busy = <String>{};
  int _linkedGeneration = 0;
  int _unlinkedCountGeneration = 0;
  int _unlinkedGeneration = 0;

  @override
  void initState() {
    super.initState();
    if (!widget.isJournal) {
      _refreshLinked();
      _refreshUnlinkedCount();
    }
  }

  @override
  void didUpdateWidget(covariant PageReferenceSections oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.isJournal) return;
    if (widget.nodeUuid != oldWidget.nodeUuid) {
      _linked = null;
      _unlinked = const [];
      _unlinkedExpanded = false;
      _linkedGeneration++;
      _unlinkedCountGeneration++;
      _unlinkedGeneration++;
      _refreshLinked();
      _refreshUnlinkedCount();
      return;
    }
    if (widget.refreshKey != oldWidget.refreshKey) {
      _refreshLinked();
      _refreshUnlinkedCount();
      if (_unlinkedExpanded) _refreshUnlinked();
    }
  }

  Future<void> _refreshLinked() async {
    final generation = ++_linkedGeneration;
    setState(() => _linkedLoading = true);
    try {
      final result = await widget.loadLinked();
      final count = await widget.loadBacklinkCount();
      if (!mounted || generation != _linkedGeneration) return;
      setState(() {
        _linked = result;
        _backlinkCount = count;
        _linkedLoading = false;
      });
    } catch (_) {
      if (!mounted || generation != _linkedGeneration) return;
      setState(() {
        _linked = null;
        _backlinkCount = 0;
        _linkedLoading = false;
      });
    }
  }

  Future<void> _refreshUnlinkedCount() async {
    final generation = ++_unlinkedCountGeneration;
    try {
      final count = await widget.loadUnlinkedCount();
      if (!mounted || generation != _unlinkedCountGeneration) return;
      setState(() => _unlinkedCount = count);
    } catch (_) {
      if (!mounted || generation != _unlinkedCountGeneration) return;
      setState(() => _unlinkedCount = 0);
    }
  }

  Future<void> _refreshUnlinked() async {
    final generation = ++_unlinkedGeneration;
    setState(() => _unlinkedLoading = true);
    try {
      final rows = await widget.loadUnlinked();
      if (!mounted || generation != _unlinkedGeneration) return;
      setState(() {
        _unlinked = rows;
        _unlinkedLoading = false;
      });
    } catch (_) {
      if (!mounted || generation != _unlinkedGeneration) return;
      setState(() {
        _unlinked = const [];
        _unlinkedLoading = false;
      });
    }
  }

  Future<void> _runAction(
    LinkedReference reference,
    ReferenceAction action, {
    required bool refreshLinked,
  }) async {
    if (_busy.contains(reference.sourceNode.uuid)) return;
    setState(() => _busy.add(reference.sourceNode.uuid));
    try {
      final changed = await action(reference);
      if (!mounted) return;
      if (!changed) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('No literal mention was found.')),
        );
      }
      if (refreshLinked) _refreshLinked();
      _refreshUnlinkedCount();
      if (_unlinkedExpanded) _refreshUnlinked();
    } finally {
      if (mounted) setState(() => _busy.remove(reference.sourceNode.uuid));
    }
  }

  @override
  Widget build(BuildContext context) {
    if (widget.isJournal) return const SizedBox.shrink();
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [_buildLinkedSection(context), _buildUnlinkedSection(context)],
    );
  }

  Widget _buildLinkedSection(BuildContext context) {
    if (_linkedLoading && _linked == null) {
      return const Padding(
        padding: EdgeInsets.all(16),
        child: LinearProgressIndicator(),
      );
    }
    if ((_backlinkCount ?? 0) == 0) return const SizedBox.shrink();
    final references = _linked?.references ?? const <LinkedReference>[];
    return _Section(
      title: 'Backlinks',
      icon: MdiIcons.linkVariant,
      count: references.length,
      expanded: true,
      onToggle: null,
      child: _ReferenceList(
        references: references,
        dateFormat: widget.dateFormat,
        onOpenNode: widget.onOpenNode,
      ),
    );
  }

  Widget _buildUnlinkedSection(BuildContext context) {
    if ((_unlinkedCount ?? 0) == 0) return const SizedBox.shrink();
    return _Section(
      title: 'Unlinked mentions',
      icon: MdiIcons.textSearch,
      count: _unlinkedCount ?? 0,
      expanded: _unlinkedExpanded,
      onToggle: () {
        HapticFeedback.lightImpact();
        setState(() => _unlinkedExpanded = !_unlinkedExpanded);
        if (_unlinkedExpanded && _unlinked.isEmpty) _refreshUnlinked();
      },
      child: !_unlinkedExpanded
          ? const SizedBox.shrink()
          : _unlinkedLoading
          ? const Padding(
              padding: EdgeInsets.all(16),
              child: LinearProgressIndicator(),
            )
          : _unlinked.isEmpty
          ? const Padding(
              padding: EdgeInsets.all(16),
              child: Text('No unlinked mentions.'),
            )
          : _ReferenceList(
              references: _unlinked,
              dateFormat: widget.dateFormat,
              onOpenNode: widget.onOpenNode,
              busy: _busy,
              onPromote: (reference) =>
                  _runAction(reference, widget.onPromote, refreshLinked: true),
              onIgnore: (reference) =>
                  _runAction(reference, widget.onIgnore, refreshLinked: false),
            ),
    );
  }
}

class _Section extends StatelessWidget {
  const _Section({
    required this.title,
    required this.icon,
    required this.count,
    required this.expanded,
    required this.onToggle,
    required this.child,
  });

  final String title;
  final IconData icon;
  final int count;
  final bool expanded;
  final VoidCallback? onToggle;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Column(
      children: [
        InkWell(
          onTap: onToggle,
          child: SizedBox(
            height: 48,
            child: Row(
              children: [
                const SizedBox(width: 12),
                Icon(icon, size: 20, color: colors.onSurfaceVariant),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    title,
                    style: Theme.of(context).textTheme.titleSmall?.copyWith(
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
                _CountBadge(count: count),
                if (onToggle != null)
                  Icon(
                    expanded ? MdiIcons.chevronDown : MdiIcons.chevronRight,
                    color: colors.onSurfaceVariant,
                  ),
                const SizedBox(width: 12),
              ],
            ),
          ),
        ),
        if (expanded) child,
      ],
    );
  }
}

class _CountBadge extends StatelessWidget {
  const _CountBadge({required this.count});

  final int count;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
      decoration: BoxDecoration(
        color: colors.surfaceContainerHighest,
        borderRadius: BorderRadius.circular(9),
      ),
      child: Text(
        '$count',
        style: Theme.of(
          context,
        ).textTheme.labelSmall?.copyWith(color: colors.onSurfaceVariant),
      ),
    );
  }
}

class _ReferenceList extends StatelessWidget {
  const _ReferenceList({
    required this.references,
    required this.dateFormat,
    required this.onOpenNode,
    this.busy = const {},
    this.onPromote,
    this.onIgnore,
  });

  final List<LinkedReference> references;
  final String dateFormat;
  final ValueChanged<String> onOpenNode;
  final Set<String> busy;
  final ValueChanged<LinkedReference>? onPromote;
  final ValueChanged<LinkedReference>? onIgnore;

  @override
  Widget build(BuildContext context) {
    return Column(
      children: [
        for (final reference in references)
          _ReferenceRow(
            reference: reference,
            dateFormat: dateFormat,
            onOpenNode: onOpenNode,
            busy: busy.contains(reference.sourceNode.uuid),
            onPromote: onPromote == null ? null : () => onPromote!(reference),
            onIgnore: onIgnore == null ? null : () => onIgnore!(reference),
          ),
      ],
    );
  }
}

class _ReferenceRow extends StatelessWidget {
  const _ReferenceRow({
    required this.reference,
    required this.dateFormat,
    required this.onOpenNode,
    required this.busy,
    this.onPromote,
    this.onIgnore,
  });

  final LinkedReference reference;
  final String dateFormat;
  final ValueChanged<String> onOpenNode;
  final bool busy;
  final VoidCallback? onPromote;
  final VoidCallback? onIgnore;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final source = reference.sourceNode;
    final page = reference.sourcePage;
    final title = resolveNodeDisplayName(source, dateFormat: dateFormat);
    final pageTitle = page == null || page.uuid == source.uuid
        ? null
        : resolveNodeDisplayName(page, dateFormat: dateFormat);
    return ListTile(
      key: ValueKey('reference-${source.uuid}'),
      contentPadding: const EdgeInsets.symmetric(horizontal: 12),
      leading: NodeIcon(
        iconField: source.icon,
        fallbackColor: colors.onSurfaceVariant,
        size: 22,
      ),
      title: Text(title, maxLines: 1, overflow: TextOverflow.ellipsis),
      subtitle: pageTitle == null && reference.linkType == 'direct'
          ? null
          : Text(
              [
                ?pageTitle,
                if (reference.linkType != 'direct') reference.linkType,
              ].join(' · '),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
            ),
      trailing: busy
          ? const SizedBox(
              width: 24,
              height: 24,
              child: CircularProgressIndicator(strokeWidth: 2),
            )
          : Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                if (onPromote != null)
                  IconButton(
                    key: ValueKey('promote-${source.uuid}'),
                    icon: Icon(MdiIcons.linkPlus),
                    tooltip: 'Promote $title to a link',
                    onPressed: onPromote,
                  ),
                if (onIgnore != null)
                  IconButton(
                    key: ValueKey('ignore-${source.uuid}'),
                    icon: Icon(MdiIcons.eyeOffOutline),
                    tooltip: 'Ignore $title on this device',
                    onPressed: onIgnore,
                  ),
                if (onPromote == null && onIgnore == null)
                  Icon(MdiIcons.chevronRight, color: colors.onSurfaceVariant),
              ],
            ),
      onTap: () => onOpenNode(source.uuid),
    );
  }
}
