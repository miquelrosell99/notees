import 'package:go_router/go_router.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';

import '../../../core/routing/router.dart';
import '../../../core/utils/ast_stringifier.dart';
import '../../../core/utils/node_display_name.dart';
import '../../../data/models/node.dart';
import '../../../data/repositories/node_cache_repository.dart';
import '../../../data/repositories/node_repository.dart';
import '../../../shared/widgets/fleet_card.dart';
import '../../../shared/widgets/templated_node_title.dart';
import 'ast_rich_text.dart';

/// Read-only live projection of an embed_ref token. Full transclusion mounts
/// only for a lone embed block; small/wide cards remain bounded identity cards.
class EmbedRefView extends StatefulWidget {
  const EmbedRefView({
    super.key,
    required this.nodeId,
    required this.cache,
    this.view,
    this.titleRepository,
    this.ancestry = const {},
  });

  final String nodeId;
  final NodeCacheRepository cache;
  final String? view;
  final NodeRepository? titleRepository;
  final Set<String> ancestry;

  @override
  State<EmbedRefView> createState() => _EmbedRefViewState();
}

class _EmbedRefViewState extends State<EmbedRefView> {
  late Future<Node> _node;

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void didUpdateWidget(covariant EmbedRefView oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.nodeId != widget.nodeId ||
        oldWidget.ancestry != widget.ancestry) {
      _load();
    }
  }

  void _load() {
    if (widget.ancestry.contains(widget.nodeId)) return;
    _node = Future.sync(
      () => widget.cache.getPageContent(widget.nodeId),
    ).then((content) => content.node);
  }

  @override
  Widget build(BuildContext context) {
    if (widget.ancestry.contains(widget.nodeId)) {
      return _EmbedNotice(label: 'Embed cycle', icon: MdiIcons.refresh);
    }
    final card = widget.view == 'small_card' || widget.view == 'wide_card';
    return FutureBuilder<Node>(
      future: _node,
      builder: (context, snapshot) {
        final node = snapshot.data;
        if (node == null) {
          if (snapshot.hasError) {
            return _EmbedNotice(
              label: 'Unavailable embed',
              icon: MdiIcons.alertCircleOutline,
            );
          }
          return const Padding(
            padding: EdgeInsets.symmetric(vertical: 8),
            child: LinearProgressIndicator(minHeight: 2),
          );
        }
        if (card) {
          return _EmbedIdentityCard(
            node: node,
            wide: widget.view == 'wide_card',
            titleRepository: widget.titleRepository,
          );
        }
        return _EmbedTree(
          node: node,
          cache: widget.cache,
          titleRepository: widget.titleRepository,
          ancestry: {...widget.ancestry, widget.nodeId},
        );
      },
    );
  }
}

class _EmbedIdentityCard extends StatelessWidget {
  const _EmbedIdentityCard({
    required this.node,
    required this.wide,
    this.titleRepository,
  });

  final Node node;
  final bool wide;
  final NodeRepository? titleRepository;

  @override
  Widget build(BuildContext context) {
    final title = _Title(node: node, repository: titleRepository);
    return FleetCard(
      onTap: () => context.push('${Routes.editor}/${node.uuid}'),
      child: Padding(
        padding: const EdgeInsets.all(12),
        child: Row(
          children: [
            Icon(
              MdiIcons.openInNew,
              size: 18,
              color: Theme.of(context).colorScheme.onSurfaceVariant,
            ),
            const SizedBox(width: 8),
            Expanded(child: title),
            if (wide) ...[
              const SizedBox(width: 12),
              Flexible(
                child: Text(
                  astToPlainText(node.name),
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: Theme.of(context).textTheme.bodySmall?.copyWith(
                    color: Theme.of(context).colorScheme.onSurfaceVariant,
                  ),
                ),
              ),
            ],
          ],
        ),
      ),
    );
  }
}

class _EmbedTree extends StatelessWidget {
  const _EmbedTree({
    required this.node,
    required this.cache,
    required this.ancestry,
    this.titleRepository,
  });

  final Node node;
  final NodeCacheRepository cache;
  final NodeRepository? titleRepository;
  final Set<String> ancestry;

  @override
  Widget build(BuildContext context) {
    final children = [...node.children]
      ..sort((a, b) => a.sequence.compareTo(b.sequence));
    return Container(
      margin: const EdgeInsets.symmetric(vertical: 6),
      padding: const EdgeInsets.only(left: 12),
      decoration: BoxDecoration(
        border: Border(
          left: BorderSide(
            color: Theme.of(context).colorScheme.outlineVariant,
            width: 2,
          ),
        ),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          _Title(node: node, repository: titleRepository),
          if (children.isEmpty)
            Padding(
              padding: const EdgeInsets.only(top: 4),
              child: AstRichText(source: node.name, maxLines: 100),
            )
          else
            for (final child in children)
              _EmbedChild(
                node: child,
                cache: cache,
                titleRepository: titleRepository,
                ancestry: ancestry,
              ),
        ],
      ),
    );
  }
}

class _EmbedChild extends StatelessWidget {
  const _EmbedChild({
    required this.node,
    required this.cache,
    required this.ancestry,
    this.titleRepository,
  });

  final Node node;
  final NodeCacheRepository cache;
  final NodeRepository? titleRepository;
  final Set<String> ancestry;

  @override
  Widget build(BuildContext context) {
    final children = [...node.children]
      ..sort((a, b) => a.sequence.compareTo(b.sequence));
    return Padding(
      padding: const EdgeInsets.only(top: 6, left: 12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          if (_loneEmbedId(node) case final targetId?)
            EmbedRefView(
              nodeId: targetId,
              cache: cache,
              titleRepository: titleRepository,
              ancestry: ancestry,
            )
          else
            AstRichText(source: node.name, maxLines: 100),
          for (final child in children)
            _EmbedChild(
              node: child,
              cache: cache,
              titleRepository: titleRepository,
              ancestry: ancestry,
            ),
        ],
      ),
    );
  }
}

String? _loneEmbedId(Node node) {
  final tokens = contentTokensFromSource(node.name);
  if (tokens.length != 1 || tokens.first['type'] != 'embed_ref') return null;
  return tokens.first['nodeId'] as String?;
}

class _Title extends StatelessWidget {
  const _Title({required this.node, this.repository});

  final Node node;
  final NodeRepository? repository;

  @override
  Widget build(BuildContext context) {
    final style = Theme.of(
      context,
    ).textTheme.titleSmall?.copyWith(fontWeight: FontWeight.w600);
    if (repository == null) {
      return Text(
        resolveNodeDisplayName(node),
        style: style,
        maxLines: 2,
        overflow: TextOverflow.ellipsis,
      );
    }
    return TemplatedNodeTitle(
      node: node,
      repository: repository,
      style: style,
      maxLines: 2,
      overflow: TextOverflow.ellipsis,
    );
  }
}

class _EmbedNotice extends StatelessWidget {
  const _EmbedNotice({required this.label, required this.icon});

  final String label;
  final IconData icon;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 6),
      child: Row(
        children: [
          Icon(
            icon,
            size: 18,
            color: Theme.of(context).colorScheme.onSurfaceVariant,
          ),
          const SizedBox(width: 6),
          Text(
            label,
            style: Theme.of(context).textTheme.bodySmall?.copyWith(
              color: Theme.of(context).colorScheme.onSurfaceVariant,
            ),
          ),
        ],
      ),
    );
  }
}
