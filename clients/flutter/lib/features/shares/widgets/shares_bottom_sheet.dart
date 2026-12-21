import 'package:flutter/services.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';
import 'package:go_router/go_router.dart';
import 'package:share_plus/share_plus.dart' as share_plus;

import 'confidential_share_section.dart';
import 'live_shared_space_section.dart';
import '../../../data/repositories/node_repository.dart';
import '../../../data/repositories/share_repository.dart';
import '../../../core/routing/router.dart';
import '../../../domain/services/live_share_publisher.dart';
import '../../../domain/services/shared_space_runtime_registry.dart';
import '../../../domain/services/share_publisher.dart';
import '../../../shared/widgets/bottom_sheet_drag_handle.dart';
import '../../../shared/widgets/fleet_card.dart';
import '../../auth/providers/auth_provider.dart';

/// Publishes and manages client-sealed static public snapshots.
class SharesBottomSheet extends StatefulWidget {
  const SharesBottomSheet({super.key, required this.nodeUuid});

  final String nodeUuid;

  static Future<void> show(BuildContext context, {required String nodeUuid}) {
    HapticFeedback.lightImpact();
    return showModalBottomSheet(
      context: context,
      isScrollControlled: true,
      showDragHandle: true,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(28)),
      ),
      builder: (_) => SharesBottomSheet(nodeUuid: nodeUuid),
    );
  }

  @override
  State<SharesBottomSheet> createState() => _SharesBottomSheetState();
}

class _SharesBottomSheetState extends State<SharesBottomSheet> {
  final _maxAccessesController = TextEditingController();
  List<Share> _shares = [];
  List<ConfidentialShareEntry> _confidentialShares = [];
  final _sessionUrls = <String, String>{};
  bool _loading = true;
  bool _busy = false;
  String? _error;
  String _linkMode = 'snapshot';
  String _expiresIn = 'never';

  @override
  void initState() {
    super.initState();
    _loadShares();
  }

  @override
  void dispose() {
    _maxAccessesController.dispose();
    super.dispose();
  }

  Future<void> _loadShares() async {
    final auth = context.read<AuthProvider>();
    if (auth.dio == null) return;
    setState(() => _loading = true);
    try {
      final repository = ShareRepository(dio: auth.dio!);
      final results = await Future.wait([
        repository.fetchNodeShares(widget.nodeUuid),
        repository.fetchNodeConfidentialShares(widget.nodeUuid),
      ]);
      if (mounted) {
        setState(() {
          _shares = results[0] as List<Share>;
          _confidentialShares = results[1] as List<ConfidentialShareEntry>;
          _error = null;
        });
      }
    } catch (e) {
      if (mounted) setState(() => _error = e.toString());
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  int? _expiryTimestamp() {
    final days = switch (_expiresIn) {
      'day' => 1,
      'week' => 7,
      'month' => 30,
      _ => 0,
    };
    if (days == 0) return null;
    return DateTime.now().add(Duration(days: days)).millisecondsSinceEpoch;
  }

  int? _maxAccesses() {
    final raw = _maxAccessesController.text.trim();
    if (raw.isEmpty) return null;
    final value = int.tryParse(raw);
    if (value == null || value < 1) {
      throw const FormatException('Maximum views must be a positive number');
    }
    return value;
  }

  Future<void> _createShare() async {
    final auth = context.read<AuthProvider>();
    final sync = auth.syncService;
    if (auth.dio == null || sync == null) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final workspaceId = await sync.getWorkspaceId();
      if (workspaceId == null) {
        throw StateError('Open a workspace before publishing');
      }
      final repository = NodeRepository(dio: auth.dio!, syncService: sync);
      final repositoryShares = ShareRepository(dio: auth.dio!);
      final Share share;
      final String url;
      if (_linkMode == 'live') {
        final publication = await publishLiveShare(
          sync: sync,
          repository: repository,
          nodeUuid: widget.nodeUuid,
          expiresAt: _expiryTimestamp(),
          maxAccesses: _maxAccesses(),
        );
        share = publication.share;
        url = publication.url;
      } else {
        final content = await repository.fetchPageContent(widget.nodeUuid);
        final sourceRevision = await sync.sourceRevision(workspaceId);
        final sealedAt = DateTime.now().millisecondsSinceEpoch;
        final sealed = await sealShareSnapshot(
          workspaceId: workspaceId,
          nodeId: widget.nodeUuid,
          sourceRevision: sourceRevision,
          sealedAt: sealedAt,
          html: renderShareSnapshotHtml(content.node),
        );
        share = await repositoryShares.createSealedSnapshot(
          nodeId: widget.nodeUuid,
          artifact: sealed.artifact,
          sourceRevision: sourceRevision,
          sealedAt: sealedAt,
          expiresAt: _expiryTimestamp(),
          maxAccesses: _maxAccesses(),
        );
        url = repositoryShares.fullShareUrl(share, sealed.key);
      }
      if (!mounted) return;
      setState(() => _sessionUrls[share.id] = url);
      await _loadShares();
      await share_plus.SharePlus.instance.share(
        share_plus.ShareParams(
          uri: Uri.parse(url),
          title: 'Shared from Notees',
        ),
      );
    } catch (e) {
      if (mounted) setState(() => _error = e.toString());
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _copy(String url) async {
    await Clipboard.setData(ClipboardData(text: url));
    if (mounted) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('Full link copied, including its key')),
      );
    }
  }

  Future<void> _revokeShare(Share share) async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: const Text('Revoke public link?'),
        content: const Text(
          'Anyone holding this link loses access on their next request.',
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: const Text('Keep link'),
          ),
          FilledButton(
            onPressed: () => Navigator.of(dialogContext).pop(true),
            child: const Text('Revoke'),
          ),
        ],
      ),
    );
    if (confirmed != true || !mounted) return;
    final auth = context.read<AuthProvider>();
    setState(() => _busy = true);
    try {
      await ShareRepository(dio: auth.dio!).revokeShare(share.id);
      if (!mounted) return;
      setState(() => _sessionUrls.remove(share.id));
      await _loadShares();
    } catch (e) {
      if (mounted) setState(() => _error = e.toString());
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final auth = context.read<AuthProvider>();
    final sync = auth.syncService;
    return SafeArea(
      child: SingleChildScrollView(
        padding: const EdgeInsets.fromLTRB(20, 8, 20, 24),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            const BottomSheetDragHandle(),
            Row(
              children: [
                Expanded(
                  child: Text(
                    'Share public link',
                    style: Theme.of(context).textTheme.titleMedium?.copyWith(
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
                IconButton(
                  icon: Icon(MdiIcons.close),
                  tooltip: 'Close',
                  onPressed: () => Navigator.of(context).pop(),
                ),
              ],
            ),
            const SizedBox(height: 8),
            Text(
              _linkMode == 'live'
                  ? 'A read-only subtree stream sealed on this device. The key travels only in the link fragment; updates reach anyone holding the live link.'
                  : 'A static, read-only copy sealed on this device. The key travels only in the link fragment; the server stores ciphertext and a token digest.',
              style: Theme.of(context).textTheme.bodySmall?.copyWith(
                color: Theme.of(context).colorScheme.onSurfaceVariant,
              ),
            ),
            const SizedBox(height: 16),
            FleetCard(
              child: Padding(
                padding: const EdgeInsets.all(16),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    DropdownButtonFormField<String>(
                      key: const ValueKey('public-link-mode'),
                      initialValue: _linkMode,
                      decoration: const InputDecoration(labelText: 'Link type'),
                      items: const [
                        DropdownMenuItem(
                          value: 'snapshot',
                          child: Text('Snapshot'),
                        ),
                        DropdownMenuItem(
                          value: 'live',
                          child: Text('Live'),
                        ),
                      ],
                      onChanged: _busy
                          ? null
                          : (value) => setState(
                              () => _linkMode = value ?? 'snapshot',
                            ),
                    ),
                    const SizedBox(height: 12),
                    DropdownButtonFormField<String>(
                      initialValue: _expiresIn,
                      decoration: const InputDecoration(
                        labelText: 'Link expiry',
                      ),
                      items: const [
                        DropdownMenuItem(value: 'never', child: Text('Never')),
                        DropdownMenuItem(value: 'day', child: Text('24 hours')),
                        DropdownMenuItem(value: 'week', child: Text('7 days')),
                        DropdownMenuItem(
                          value: 'month',
                          child: Text('30 days'),
                        ),
                      ],
                      onChanged: _busy
                          ? null
                          : (value) =>
                                setState(() => _expiresIn = value ?? 'never'),
                    ),
                    const SizedBox(height: 12),
                    TextField(
                      controller: _maxAccessesController,
                      enabled: !_busy,
                      keyboardType: TextInputType.number,
                      inputFormatters: [FilteringTextInputFormatter.digitsOnly],
                      decoration: const InputDecoration(
                        labelText: 'Maximum views (optional)',
                        hintText: 'No view limit',
                      ),
                    ),
                    const SizedBox(height: 16),
                    FilledButton.icon(
                      onPressed: _busy ? null : _createShare,
                      icon: _busy
                          ? const SizedBox(
                              width: 18,
                              height: 18,
                              child: CircularProgressIndicator(strokeWidth: 2),
                            )
                          : Icon(MdiIcons.shareVariant),
                      label: Text(
                        _busy
                            ? 'Working…'
                            : _linkMode == 'live'
                            ? 'Create and share live link'
                            : 'Create and share link',
                      ),
                    ),
                  ],
                ),
              ),
            ),
            if (auth.dio != null && sync != null) ...[
              const SizedBox(height: 16),
              LiveSharedSpaceSection(
                runtime: SharedSpaceRuntimeRegistry.forSource(
                  source: sync,
                  dio: auth.dio!,
                  ownerUserId: auth.user?.uuid ?? sync.actorId,
                ),
                nodeUuid: widget.nodeUuid,
                onOpenTarget: (sharedWorkspaceId) async {
                  final router = GoRouter.of(context);
                  if (mounted) Navigator.of(context).pop();
                  await auth.switchWorkspace(sharedWorkspaceId);
                  router.go('${Routes.editor}/${widget.nodeUuid}');
                },
              ),
            ],
            const SizedBox(height: 16),
            ConfidentialShareSection(
              nodeUuid: widget.nodeUuid,
              expiresAt: _expiryTimestamp,
              maxAccesses: _maxAccesses,
              onCreated: _loadShares,
            ),
            if (_error != null)
              Padding(
                padding: const EdgeInsets.only(top: 12),
                child: Semantics(
                  liveRegion: true,
                  child: Text(
                    _error!,
                    style: TextStyle(
                      color: Theme.of(context).colorScheme.error,
                    ),
                  ),
                ),
              ),
            const SizedBox(height: 20),
            Text('Public links', style: Theme.of(context).textTheme.titleSmall),
            const SizedBox(height: 8),
            _buildSharesList(),
            const SizedBox(height: 20),
            Text(
              'Confidential shares',
              style: Theme.of(context).textTheme.titleSmall,
            ),
            const SizedBox(height: 8),
            _buildConfidentialList(),
          ],
        ),
      ),
    );
  }

  Future<void> _revokeConfidentialShare(ConfidentialShareEntry share) async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: const Text('Revoke confidential share?'),
        content: const Text(
          'The recipient loses access to this sealed snapshot on their next request.',
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: const Text('Keep share'),
          ),
          FilledButton(
            onPressed: () => Navigator.of(dialogContext).pop(true),
            child: const Text('Revoke'),
          ),
        ],
      ),
    );
    if (confirmed != true || !mounted) return;
    final auth = context.read<AuthProvider>();
    setState(() => _busy = true);
    try {
      await ShareRepository(dio: auth.dio!).revokeShare(share.id);
      await _loadShares();
    } catch (error) {
      if (mounted) setState(() => _error = error.toString());
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Widget _buildConfidentialList() {
    if (_loading) return const SizedBox.shrink();
    if (_confidentialShares.isEmpty) {
      return const Padding(
        padding: EdgeInsets.symmetric(vertical: 16),
        child: Text('No confidential shares yet'),
      );
    }
    return Column(
      children: [
        for (final share in _confidentialShares)
          ListTile(
            contentPadding: EdgeInsets.zero,
            leading: Icon(MdiIcons.lockOutline),
            title: Text(share.displayName),
            subtitle: Text(
              '${share.subjectEmail ?? 'Recipient'} · ${share.active ? 'Active' : 'Revoked'}',
            ),
            trailing: share.active
                ? TextButton(
                    onPressed: _busy
                        ? null
                        : () => _revokeConfidentialShare(share),
                    child: const Text('Revoke'),
                  )
                : null,
          ),
      ],
    );
  }

  Widget _buildSharesList() {
    if (_loading && _shares.isEmpty) {
      return const Center(child: CircularProgressIndicator());
    }
    if (_shares.isEmpty) {
      return const Padding(
        padding: EdgeInsets.symmetric(vertical: 16),
        child: Text('No public links yet'),
      );
    }
    return Column(
      children: [
        for (final share in _shares) ...[
          _ShareRow(
            share: share,
            url: _sessionUrls[share.id],
            busy: _busy,
            onCopy: () => _copy(_sessionUrls[share.id]!),
            onShare: () => share_plus.SharePlus.instance.share(
              share_plus.ShareParams(uri: Uri.parse(_sessionUrls[share.id]!)),
            ),
            onRevoke: () => _revokeShare(share),
          ),
          const Divider(height: 1),
        ],
      ],
    );
  }
}

class _ShareRow extends StatelessWidget {
  const _ShareRow({
    required this.share,
    required this.url,
    required this.busy,
    required this.onCopy,
    required this.onShare,
    required this.onRevoke,
  });

  final Share share;
  final String? url;
  final bool busy;
  final VoidCallback onCopy;
  final Future<void> Function() onShare;
  final VoidCallback onRevoke;

  @override
  Widget build(BuildContext context) {
    final created = DateTime.fromMillisecondsSinceEpoch(share.createdAt);
    final status = share.active
        ? 'Created ${created.toLocal().toIso8601String().split('T').first}'
        : 'Revoked';
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(status),
          const SizedBox(height: 4),
          Text(
            url ??
                (share.active
                    ? share.mode == 'live'
                          ? 'Live E2EE link · streams subtree updates'
                          : 'Sealed snapshot · full URL available only when minted'
                    : 'This link no longer resolves'),
            maxLines: url == null ? 2 : 3,
            overflow: TextOverflow.ellipsis,
            style: Theme.of(context).textTheme.bodySmall?.copyWith(
              color: Theme.of(context).colorScheme.onSurfaceVariant,
            ),
          ),
          if (share.active)
            Wrap(
              spacing: 4,
              children: [
                if (url != null) ...[
                  TextButton.icon(
                    onPressed: onCopy,
                    icon: Icon(MdiIcons.contentCopy, size: 18),
                    label: const Text('Copy'),
                  ),
                  TextButton.icon(
                    onPressed: onShare,
                    icon: Icon(MdiIcons.shareVariant, size: 18),
                    label: const Text('Share'),
                  ),
                ],
                TextButton.icon(
                  onPressed: busy ? null : onRevoke,
                  icon: Icon(MdiIcons.linkVariantOff, size: 18),
                  label: const Text('Revoke'),
                ),
              ],
            ),
        ],
      ),
    );
  }
}
