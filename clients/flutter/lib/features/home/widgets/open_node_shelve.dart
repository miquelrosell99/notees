import 'dart:async';

import 'package:go_router/go_router.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../../../core/api/error_reporter.dart';
import '../../../core/routing/router.dart';
import '../../../core/utils/node_icon.dart';
import '../../../data/repositories/node_repository.dart';
import '../../auth/providers/auth_provider.dart';
import '../providers/open_nodes_provider.dart';

class OpenNodeShelve extends StatefulWidget {
  const OpenNodeShelve({super.key, this.validate = true});

  final bool validate;

  @override
  State<OpenNodeShelve> createState() => _OpenNodeShelveState();
}

class _OpenNodeShelveState extends State<OpenNodeShelve> {
  String? _validationSignature;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (!widget.validate) return;
    final entries = context.read<OpenNodesProvider>().entries;
    final signature = entries.map((entry) => entry.uuid).join('|');
    if (signature == _validationSignature) return;
    _validationSignature = signature;
    if (entries.isEmpty) return;
    final auth = context.read<AuthProvider>();
    final dio = auth.dio;
    if (dio == null) return;
    final repo = NodeRepository(dio: dio, syncService: auth.syncService);
    final openNodes = context.read<OpenNodesProvider>();
    unawaited(
      repo
          .fetchNodesByUuids(entries.map((entry) => entry.uuid).toList())
          .then(
            (nodes) => openNodes.pruneMissing(
              () async => nodes.map((node) => node.uuid).toSet(),
            ),
          ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final openNodes = context.watch<OpenNodesProvider>();
    final entries = openNodes.entries;
    if (entries.isEmpty) return const SizedBox.shrink();
    final colors = Theme.of(context).colorScheme;
    final expanded = openNodes.expanded;
    return Material(
      color: colors.surfaceContainerHighest,
      child: SafeArea(
        top: false,
        child: AnimatedSize(
          duration: MediaQuery.disableAnimationsOf(context)
              ? Duration.zero
              : const Duration(milliseconds: 180),
          curve: Curves.easeInOutCubic,
          child: SizedBox(
            height: expanded ? 112 : 40,
            child: Column(
              children: [
                SizedBox(
                  height: 40,
                  child: Row(
                    children: [
                      const SizedBox(width: 16),
                      Icon(
                        MdiIcons.dockBottom,
                        size: 18,
                        color: colors.onSurfaceVariant,
                      ),
                      const SizedBox(width: 8),
                      Text(
                        'Shelve · ${entries.length}',
                        style: Theme.of(context).textTheme.labelLarge,
                      ),
                      const Spacer(),
                      if (expanded)
                        Semantics(
                          button: true,
                          label: 'Close all nodes',
                          child: IconButton(
                            onPressed: () => _closeAll(openNodes),
                            icon: Icon(
                              MdiIcons.closeBoxMultipleOutline,
                              size: 20,
                            ),
                          ),
                        ),
                      Semantics(
                        button: true,
                        label: expanded ? 'Collapse shelve' : 'Expand shelve',
                        child: IconButton(
                          onPressed: openNodes.toggleExpanded,
                          icon: Icon(
                            expanded ? MdiIcons.chevronDown : MdiIcons.chevronUp,
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
                if (expanded)
                  Expanded(
                    child: ListView.separated(
                      padding: const EdgeInsets.fromLTRB(12, 0, 12, 8),
                      scrollDirection: Axis.horizontal,
                      itemCount: entries.length,
                      separatorBuilder: (_, _) => const SizedBox(width: 8),
                      itemBuilder: (context, index) {
                        final entry = entries[index];
                        return _ShelveCard(
                          entry: entry,
                          active: entry.uuid == openNodes.activeUuid,
                          onOpen: () => _open(openNodes, entry),
                          onClose: () => _close(openNodes, entry),
                          onCloseOthers: () =>
                              openNodes.closeOthers(entry.uuid),
                        );
                      },
                    ),
                  ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  void _open(OpenNodesProvider openNodes, OpenNodeEntry entry) {
    openNodes.setActive(entry.uuid);
    GoRouter.of(apiErrorNavigatorKey.currentContext ?? context)
        .go('${Routes.editor}/${entry.uuid}');
  }

  void _close(OpenNodesProvider openNodes, OpenNodeEntry entry) {
    final wasActive = openNodes.activeUuid == entry.uuid;
    openNodes.close(entry.uuid);
    if (!wasActive) return;
    final next = openNodes.entries.firstOrNull;
    GoRouter.of(apiErrorNavigatorKey.currentContext ?? context).go(
      next == null ? Routes.dashboard : '${Routes.editor}/${next.uuid}',
    );
  }

  void _closeAll(OpenNodesProvider openNodes) {
    final hadActive = openNodes.activeUuid != null;
    openNodes.closeAll();
    if (hadActive) {
      GoRouter.of(apiErrorNavigatorKey.currentContext ?? context)
          .go(Routes.dashboard);
    }
  }
}

class _ShelveCard extends StatelessWidget {
  const _ShelveCard({
    required this.entry,
    required this.active,
    required this.onOpen,
    required this.onClose,
    required this.onCloseOthers,
  });

  final OpenNodeEntry entry;
  final bool active;
  final VoidCallback onOpen;
  final VoidCallback onClose;
  final VoidCallback onCloseOthers;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Material(
      color: active ? colors.primaryContainer : colors.surface,
      borderRadius: BorderRadius.circular(12),
      child: InkWell(
        onTap: onOpen,
        onLongPress: () => _showMenu(context),
        borderRadius: BorderRadius.circular(12),
        child: SizedBox(
          width: 176,
          child: Row(
            children: [
              const SizedBox(width: 10),
              NodeIcon(
                iconField: entry.icon,
                size: 18,
                fallbackColor: active
                    ? colors.onPrimaryContainer
                    : colors.onSurfaceVariant,
              ),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  entry.title,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: Theme.of(context).textTheme.bodyMedium?.copyWith(
                    color: active
                        ? colors.onPrimaryContainer
                        : colors.onSurface,
                    fontWeight: active ? FontWeight.w600 : null,
                  ),
                ),
              ),
              Semantics(
                button: true,
                label: 'Close ${entry.title}',
                child: IconButton(
                  constraints: const BoxConstraints(minWidth: 48, minHeight: 48),
                  padding: EdgeInsets.zero,
                  onPressed: onClose,
                  icon: Icon(
                    MdiIcons.close,
                    size: 18,
                    color: active
                        ? colors.onPrimaryContainer
                        : colors.onSurfaceVariant,
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  void _showMenu(BuildContext context) {
    showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      builder: (sheetContext) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            ListTile(
              leading: Icon(MdiIcons.openInApp),
              title: const Text('Open node'),
              onTap: () {
                Navigator.of(sheetContext).pop();
                onOpen();
              },
            ),
            ListTile(
              leading: Icon(MdiIcons.closeBoxMultipleOutline),
              title: const Text('Close other nodes'),
              onTap: () {
                Navigator.of(sheetContext).pop();
                onCloseOthers();
              },
            ),
            ListTile(
              leading: Icon(MdiIcons.close),
              title: const Text('Close node'),
              onTap: () {
                Navigator.of(sheetContext).pop();
                onClose();
              },
            ),
          ],
        ),
      ),
    );
  }
}
