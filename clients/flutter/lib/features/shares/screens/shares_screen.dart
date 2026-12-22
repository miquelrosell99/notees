import 'package:go_router/go_router.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../../../core/routing/router.dart';
import '../../../core/utils/node_icon.dart';
import '../../../data/models/node.dart';
import '../../../data/repositories/share_repository.dart';
import '../../../shared/widgets/empty_state.dart';
import '../../../shared/widgets/fleet_card.dart';
import '../../auth/providers/auth_provider.dart';
import '../widgets/confidential_share_view.dart';

class SharesScreen extends StatefulWidget {
  const SharesScreen({super.key});

  @override
  State<SharesScreen> createState() => _SharesScreenState();
}

class _SharesScreenState extends State<SharesScreen> {
  List<UnifiedShareEntry> _shares = const [];
  UnifiedShareInbox _inbox = const UnifiedShareInbox(
    grants: [],
    confidential: [],
  );
  Map<String, Node> _nodes = const {};
  List<ShareAuditEvent>? _audit;
  final Set<String> _busyIds = {};
  var _loading = true;
  var _auditLoading = false;
  var _activity = false;
  String? _error;
  String? _auditError;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    final auth = context.read<AuthProvider>();
    final dio = auth.dio;
    if (dio == null) {
      setState(() {
        _loading = false;
        _error = 'Sign in to manage shares.';
      });
      return;
    }
    setState(() {
      _loading = true;
      _error = null;
    });
    final repository = ShareRepository(dio: dio);
    var shares = _shares;
    String? loadError;
    try {
      shares = await repository.fetchUnifiedShares();
    } catch (error) {
      loadError = '$error';
    }
    var inbox = _inbox;
    try {
      inbox = await repository.fetchUnifiedInbox();
    } catch (_) {
      inbox = const UnifiedShareInbox(grants: [], confidential: []);
    }
    if (!mounted) return;
    setState(() {
      _shares = shares;
      _inbox = inbox;
      _error = loadError;
      _loading = false;
    });
    final sync = auth.syncService;
    if (sync != null) {
      try {
        final rows = await sync.cache.getByUuids([
          ...shares.map((share) => share.nodeId),
          ...inbox.grants.map((grant) => grant.nodeId),
        ]);
        if (mounted) {
          setState(() => _nodes = {for (final node in rows) node.uuid: node});
        }
      } catch (_) {}
    }
  }

  Future<void> _loadAudit() async {
    final dio = context.read<AuthProvider>().dio;
    if (dio == null || _auditLoading) return;
    setState(() {
      _auditLoading = true;
      _auditError = null;
    });
    try {
      final events = await ShareRepository(dio: dio).fetchShareAudit();
      if (mounted) setState(() => _audit = events);
    } catch (error) {
      if (mounted) setState(() => _auditError = '$error');
    } finally {
      if (mounted) setState(() => _auditLoading = false);
    }
  }

  Future<void> _mutate(
    String id,
    Future<void> Function(ShareRepository repository) action,
  ) async {
    if (_busyIds.contains(id)) return;
    final dio = context.read<AuthProvider>().dio;
    if (dio == null) return;
    setState(() {
      _busyIds.add(id);
      _error = null;
    });
    try {
      await action(ShareRepository(dio: dio));
      await _load();
    } catch (error) {
      if (mounted) setState(() => _error = '$error');
    } finally {
      if (mounted) setState(() => _busyIds.remove(id));
    }
  }

  Future<bool> _confirm(String title, String body, String confirmLabel) async {
    return await showModalBottomSheet<bool>(
          context: context,
          showDragHandle: true,
          builder: (sheetContext) => SafeArea(
            child: SingleChildScrollView(
              padding: const EdgeInsets.fromLTRB(20, 4, 20, 16),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Text(title, style: Theme.of(context).textTheme.titleMedium),
                  const SizedBox(height: 12),
                  Text(body),
                  const SizedBox(height: 20),
                  Row(
                    children: [
                      Expanded(
                        child: OutlinedButton(
                          onPressed: () =>
                              Navigator.of(sheetContext).pop(false),
                          child: const Text('Cancel'),
                        ),
                      ),
                      const SizedBox(width: 12),
                      Expanded(
                        child: FilledButton(
                          key: const ValueKey('share-confirm-action'),
                          onPressed: () => Navigator.of(sheetContext).pop(true),
                          child: Text(confirmLabel),
                        ),
                      ),
                    ],
                  ),
                ],
              ),
            ),
          ),
        ) ??
        false;
  }

  void _openNode(String nodeId) {
    if (nodeId.isNotEmpty) context.push('${Routes.editor}/$nodeId');
  }

  String _timestamp(int milliseconds) {
    final date = DateTime.fromMillisecondsSinceEpoch(milliseconds).toLocal();
    return '${date.year.toString().padLeft(4, '0')}-'
        '${date.month.toString().padLeft(2, '0')}-'
        '${date.day.toString().padLeft(2, '0')}';
  }

  String _shareMeta(UnifiedShareEntry share) {
    final parts = <String>[];
    if (share.kind == 'link') {
      parts.add(share.mode == 'live' ? 'Live link' : 'Sealed link');
      if (!share.hasArtifact) parts.add('No artifact');
    } else if (share.kind == 'grant') {
      parts.add(share.capability == 'edit' ? 'Can edit' : 'Can read');
      parts.add(share.subjectEmail ?? share.subjectUserId ?? 'member');
    } else {
      parts.add('Confidential');
      if (share.subjectEmail != null) parts.add(share.subjectEmail!);
    }
    if (share.sealedAt != null) {
      parts.add('Snapshot ${_timestamp(share.sealedAt!)}');
    }
    if (share.sourceRevision != null) {
      parts.add('revision ${share.sourceRevision}');
    }
    parts.add('Created ${_timestamp(share.createdAt)}');
    if (share.expiresAt != null) {
      parts.add('Expires ${_timestamp(share.expiresAt!)}');
    }
    if (share.maxAccesses != null) {
      parts.add('${share.accessCount}/${share.maxAccesses} views');
    }
    return parts.join(' · ');
  }

  String _shareName(UnifiedShareEntry share) {
    if (share.kind == 'sealed' && share.displayName != null) {
      return share.displayName!;
    }
    return _nodes[share.nodeId]?.displayName ?? 'Untitled';
  }

  @override
  Widget build(BuildContext context) {
    final liveShares = _shares.where((share) => share.active).toList();
    return Scaffold(
      appBar: AppBar(
        title: const Text('Shares'),
        actions: [
          IconButton(
            onPressed: _loading ? null : _load,
            tooltip: 'Refresh shares',
            icon: Icon(MdiIcons.refresh),
          ),
        ],
      ),
      body: Column(
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 4, 16, 12),
            child: SegmentedButton<bool>(
              segments: [
                ButtonSegment(
                  value: false,
                  label: Text('Shares ${liveShares.length}'),
                  icon: Icon(MdiIcons.shareVariantOutline),
                ),
                ButtonSegment(
                  value: true,
                  label: const Text('Activity'),
                  icon: Icon(MdiIcons.history),
                ),
              ],
              selected: {_activity},
              onSelectionChanged: (selection) {
                final activity = selection.single;
                setState(() => _activity = activity);
                if (activity && _audit == null && _auditError == null) {
                  _loadAudit();
                }
              },
            ),
          ),
          Expanded(child: _activity ? _buildAudit() : _buildShares(liveShares)),
        ],
      ),
    );
  }

  Widget _buildShares(List<UnifiedShareEntry> liveShares) {
    return RefreshIndicator(
      onRefresh: _load,
      child: ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        padding: const EdgeInsets.fromLTRB(16, 0, 16, 24),
        children: [
          Center(
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 900),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  if (_loading)
                    const Padding(
                      padding: EdgeInsets.all(32),
                      child: Center(child: CircularProgressIndicator()),
                    )
                  else ...[
                    if (_error != null) ...[
                      if (_error!.contains('owner/admin only'))
                        EmptyState(
                          icon: MdiIcons.lockOutline,
                          title: 'Shares are managed by workspace owners',
                          subtitle:
                              'Ask an owner or admin to manage links for this workspace.',
                        )
                      else
                        Column(
                          children: [
                            EmptyState(
                              icon: MdiIcons.alertCircleOutline,
                              title: 'Could not load shares',
                              subtitle: _error!,
                            ),
                            FilledButton(
                              onPressed: _load,
                              child: const Text('Retry'),
                            ),
                          ],
                        ),
                      const SizedBox(height: 16),
                    ],
                    if (liveShares.isEmpty && _error == null)
                      EmptyState(
                        icon: MdiIcons.shareVariantOutline,
                        title: 'No outgoing shares',
                        subtitle:
                            'Publish a page from its Share dialog to see it here.',
                      )
                    else
                      for (final share in liveShares) _shareCard(share),
                    if (_inbox.grants.isNotEmpty ||
                        _inbox.confidential.isNotEmpty) ...[
                      const SizedBox(height: 20),
                      Text(
                        'Shared with me',
                        style: Theme.of(context).textTheme.titleMedium,
                      ),
                      const SizedBox(height: 4),
                      Text(
                        'Incoming grants and password-sealed snapshots.',
                        style: Theme.of(context).textTheme.bodySmall?.copyWith(
                          color: Theme.of(context).colorScheme.onSurfaceVariant,
                        ),
                      ),
                      const SizedBox(height: 12),
                      for (final share in _inbox.confidential)
                        _confidentialCard(share),
                      for (final grant in _inbox.grants) _grantCard(grant),
                    ],
                  ],
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _shareCard(UnifiedShareEntry share) {
    final node = _nodes[share.nodeId];
    final busy = _busyIds.contains(share.id);
    return FleetCard(
      key: ValueKey('unified-share-${share.id}'),
      margin: const EdgeInsets.only(bottom: 10),
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                if (node != null)
                  NodeIcon(iconField: node.icon, size: 20)
                else
                  Icon(
                    share.kind == 'sealed'
                        ? MdiIcons.lockOutline
                        : MdiIcons.shareVariantOutline,
                    size: 20,
                  ),
                const SizedBox(width: 10),
                Expanded(
                  child: Text(
                    _shareName(share),
                    style: Theme.of(context).textTheme.titleSmall,
                  ),
                ),
              ],
            ),
            const SizedBox(height: 6),
            Text(
              _shareMeta(share),
              style: Theme.of(context).textTheme.bodySmall?.copyWith(
                color: Theme.of(context).colorScheme.onSurfaceVariant,
              ),
            ),
            const SizedBox(height: 8),
            Wrap(
              spacing: 4,
              runSpacing: 4,
              children: [
                TextButton.icon(
                  onPressed: busy ? null : () => _openNode(share.nodeId),
                  icon: Icon(MdiIcons.openInApp, size: 18),
                  label: const Text('Open'),
                ),
                if (share.hasArtifact)
                  TextButton.icon(
                    onPressed: busy
                        ? null
                        : () async {
                            if (await _confirm(
                              'Delete shared copy?',
                              'The ciphertext is deleted. Minimal audit history is kept.',
                              'Delete copy',
                            )) {
                              await _mutate(
                                share.id,
                                (repository) =>
                                    repository.purgeShareArtifact(share.id),
                              );
                            }
                          },
                    icon: Icon(MdiIcons.deleteOutline, size: 18),
                    label: const Text('Delete copy'),
                  ),
                TextButton.icon(
                  key: ValueKey('revoke-share-${share.id}'),
                  onPressed: busy
                      ? null
                      : () async {
                          if (await _confirm(
                            'Revoke this share?',
                            'Anyone holding the link or grant loses access immediately.',
                            'Revoke',
                          )) {
                            await _mutate(
                              share.id,
                              (repository) => repository.revokeShare(share.id),
                            );
                          }
                        },
                  icon: Icon(MdiIcons.linkVariantOff, size: 18),
                  label: Text(busy ? 'Working…' : 'Revoke'),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }

  Widget _confidentialCard(ConfidentialShareEntry share) {
    return FleetCard(
      key: ValueKey('confidential-share-${share.id}'),
      margin: const EdgeInsets.only(bottom: 10),
      child: ListTile(
        leading: Icon(MdiIcons.lockOutline),
        title: Text(share.displayName),
        subtitle: Text(
          'From ${share.grantedByDisplayName ?? share.grantedByEmail ?? 'workspace owner'}'
          '${share.maxAccesses != null ? ' · ${share.accessCount}/${share.maxAccesses} views' : ''}',
        ),
        trailing: Icon(MdiIcons.chevronRight),
        onTap: () => ConfidentialShareView.show(context, share),
      ),
    );
  }

  Widget _grantCard(InboxGrantEntry grant) {
    final node = _nodes[grant.nodeId];
    return FleetCard(
      key: ValueKey('incoming-grant-${grant.id}'),
      margin: const EdgeInsets.only(bottom: 10),
      child: ListTile(
        leading: node == null
            ? Icon(MdiIcons.shareVariantOutline)
            : NodeIcon(iconField: node.icon, size: 20),
        title: Text(node?.displayName ?? 'Untitled'),
        subtitle: Text(
          '${grant.role == 'edit' ? 'Can edit' : 'Can read'} · '
          'From ${grant.grantedByDisplayName ?? grant.grantedByEmail ?? 'workspace owner'}',
        ),
        trailing: Icon(MdiIcons.chevronRight),
        onTap: () => _openNode(grant.nodeId),
      ),
    );
  }

  Widget _buildAudit() {
    return RefreshIndicator(
      onRefresh: _loadAudit,
      child: ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        padding: const EdgeInsets.fromLTRB(16, 0, 16, 24),
        children: [
          Center(
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 900),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  if (_auditLoading)
                    const Padding(
                      padding: EdgeInsets.all(32),
                      child: Center(child: CircularProgressIndicator()),
                    )
                  else if (_auditError != null)
                    Column(
                      children: [
                        EmptyState(
                          icon: MdiIcons.alertCircleOutline,
                          title: 'Could not load activity',
                          subtitle: _auditError!,
                        ),
                        FilledButton(
                          onPressed: _loadAudit,
                          child: const Text('Retry'),
                        ),
                      ],
                    )
                  else if (_audit == null || _audit!.isEmpty)
                    EmptyState(
                      icon: MdiIcons.history,
                      title: 'No share activity',
                      subtitle:
                          'Lifecycle and access events will appear here without tokens or content.',
                    )
                  else
                    for (final event in _audit!)
                      FleetCard(
                        margin: const EdgeInsets.only(bottom: 8),
                        child: ListTile(
                          leading: Icon(MdiIcons.history),
                          title: Text('${event.event} · ${event.outcome}'),
                          subtitle: Text(
                            '${event.kind} · ${event.shareId} · ${_timestamp(event.at)}'
                            '${event.actorId == null ? '' : ' · ${event.actorId}'}',
                          ),
                        ),
                      ),
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }
}
