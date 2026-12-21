import 'package:flutter/services.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../../../core/utils/node_display_name.dart';
import '../../../data/repositories/node_repository.dart';
import '../../../data/repositories/share_repository.dart';
import '../../../domain/services/confidential_share.dart';
import '../../../domain/services/share_publisher.dart';
import '../../../shared/widgets/fleet_card.dart';
import '../../auth/providers/auth_provider.dart';

class ConfidentialShareSection extends StatefulWidget {
  const ConfidentialShareSection({
    super.key,
    required this.nodeUuid,
    required this.expiresAt,
    required this.maxAccesses,
    required this.onCreated,
  });

  final String nodeUuid;
  final int? Function() expiresAt;
  final int? Function() maxAccesses;
  final Future<void> Function() onCreated;

  @override
  State<ConfidentialShareSection> createState() =>
      _ConfidentialShareSectionState();
}

class _ConfidentialShareSectionState extends State<ConfidentialShareSection> {
  final _emailController = TextEditingController();
  late final _passwordController = TextEditingController(
    text: generateConfidentialPassphrase(),
  );
  String? _lastPassword;
  bool _busy = false;
  bool _done = false;
  String? _error;

  @override
  void dispose() {
    _emailController.dispose();
    _passwordController.dispose();
    super.dispose();
  }

  void _regenerate() {
    setState(() {
      _passwordController.text = generateConfidentialPassphrase();
      _lastPassword = null;
      _done = false;
      _error = null;
    });
  }

  Future<void> _copyPassword() async {
    final password = _passwordController.text.isNotEmpty
        ? _passwordController.text
        : _lastPassword;
    if (password == null || password.isEmpty) return;
    await Clipboard.setData(ClipboardData(text: password));
    if (mounted) {
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(const SnackBar(content: Text('Password copied')));
    }
  }

  Future<void> _create() async {
    final auth = context.read<AuthProvider>();
    final sync = auth.syncService;
    final email = _emailController.text.trim();
    final password = _passwordController.text;
    if (auth.dio == null || sync == null || email.isEmpty || password.isEmpty) {
      return;
    }
    setState(() {
      _busy = true;
      _done = false;
      _error = null;
    });
    try {
      final workspaceId = await sync.getWorkspaceId();
      if (workspaceId == null) {
        throw StateError('Open a workspace before publishing');
      }
      final repository = NodeRepository(dio: auth.dio!, syncService: sync);
      final content = await repository.fetchPageContent(widget.nodeUuid);
      final sourceRevision = await sync.sourceRevision(workspaceId);
      final sealedAt = DateTime.now().millisecondsSinceEpoch;
      final sealed = await sealConfidentialSnapshot(
        workspaceId: workspaceId,
        nodeId: widget.nodeUuid,
        sourceRevision: sourceRevision,
        sealedAt: sealedAt,
        html: renderShareSnapshotHtml(content.node),
        password: password,
      );
      await ShareRepository(dio: auth.dio!).createConfidentialShare(
        nodeId: widget.nodeUuid,
        recipientEmail: email,
        displayName: resolveNodeDisplayName(content.node).isEmpty
            ? 'Shared page'
            : resolveNodeDisplayName(content.node),
        artifact: sealed.artifact,
        salt: sealed.salt,
        kdf: sealed.kdf,
        sourceRevision: sourceRevision,
        sealedAt: sealedAt,
        expiresAt: widget.expiresAt(),
        maxAccesses: widget.maxAccesses(),
      );
      await widget.onCreated();
      if (!mounted) return;
      setState(() {
        _lastPassword = password;
        _passwordController.clear();
        _done = true;
      });
    } catch (error) {
      if (mounted) setState(() => _error = error.toString());
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return FleetCard(
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text(
              'Confidential share',
              style: Theme.of(context).textTheme.titleSmall,
            ),
            const SizedBox(height: 8),
            Text(
              'For someone with no workspace access. The snapshot is sealed with a password you share separately; their matching account can read it, not edit it.',
              style: Theme.of(context).textTheme.bodySmall?.copyWith(
                color: Theme.of(context).colorScheme.onSurfaceVariant,
              ),
            ),
            const SizedBox(height: 12),
            TextField(
              key: const ValueKey('confidential-email'),
              controller: _emailController,
              enabled: !_busy,
              onChanged: (_) => setState(() {}),
              keyboardType: TextInputType.emailAddress,
              autocorrect: false,
              decoration: const InputDecoration(
                labelText: 'Recipient email',
                hintText: 'person@example.com',
              ),
            ),
            const SizedBox(height: 12),
            TextField(
              key: const ValueKey('confidential-password'),
              controller: _passwordController,
              enabled: !_busy,
              obscureText: true,
              autocorrect: false,
              enableSuggestions: false,
              onChanged: (_) => setState(() {
                _lastPassword = null;
                _done = false;
              }),
              decoration: const InputDecoration(labelText: 'Password'),
            ),
            const SizedBox(height: 8),
            Wrap(
              spacing: 4,
              runSpacing: 4,
              children: [
                TextButton.icon(
                  onPressed: _busy ? null : _regenerate,
                  icon: Icon(MdiIcons.refresh, size: 18),
                  label: const Text('Regenerate'),
                ),
                TextButton.icon(
                  onPressed:
                      _busy ||
                          (_passwordController.text.isEmpty &&
                              _lastPassword == null)
                      ? null
                      : _copyPassword,
                  icon: Icon(MdiIcons.contentCopy, size: 18),
                  label: const Text('Copy password'),
                ),
              ],
            ),
            const SizedBox(height: 8),
            FilledButton.icon(
              key: const ValueKey('confidential-create'),
              onPressed:
                  _busy ||
                      _emailController.text.trim().isEmpty ||
                      _passwordController.text.isEmpty
                  ? null
                  : _create,
              icon: _busy
                  ? const SizedBox(
                      width: 18,
                      height: 18,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    )
                  : Icon(MdiIcons.lockOutline),
              label: Text(_busy ? 'Sealing…' : 'Seal & share'),
            ),
            if (_done)
              const Padding(
                padding: EdgeInsets.only(top: 12),
                child: Text(
                  'Sealed. Share the password out of band; the recipient opens it from Shares.',
                ),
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
          ],
        ),
      ),
    );
  }
}
