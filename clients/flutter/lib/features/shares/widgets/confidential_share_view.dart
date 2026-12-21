import 'package:flutter_html/flutter_html.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../../data/repositories/share_repository.dart';
import '../../../domain/services/confidential_share.dart';
import '../../auth/providers/auth_provider.dart';

class ConfidentialShareView extends StatefulWidget {
  const ConfidentialShareView({super.key, required this.share});

  final ConfidentialShareEntry share;

  static Future<void> show(BuildContext context, ConfidentialShareEntry share) {
    return showModalBottomSheet(
      context: context,
      isScrollControlled: true,
      showDragHandle: true,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(28)),
      ),
      builder: (_) => FractionallySizedBox(
        heightFactor: 0.92,
        child: ConfidentialShareView(share: share),
      ),
    );
  }

  @override
  State<ConfidentialShareView> createState() => _ConfidentialShareViewState();
}

class _ConfidentialShareViewState extends State<ConfidentialShareView> {
  final _passwordController = TextEditingController();
  String? _html;
  String? _error;
  bool _busy = false;

  @override
  void dispose() {
    _passwordController.dispose();
    super.dispose();
  }

  Future<void> _open() async {
    final password = _passwordController.text;
    if (password.isEmpty) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final auth = context.read<AuthProvider>();
      if (auth.dio == null) throw StateError('No server session');
      final sealed = await ShareRepository(
        dio: auth.dio!,
      ).fetchConfidentialArtifact(widget.share.id);
      final html = await openConfidentialSnapshot(
        artifact: sealed.artifact,
        password: password,
        salt: sealed.salt,
        kdf: sealed.kdf,
      );
      if (!mounted) return;
      _passwordController.clear();
      setState(() => _html = html);
    } catch (error) {
      debugPrint('Confidential share open failed: $error');
      if (mounted) {
        setState(
          () => _error = 'Wrong password, or the share could not be fetched.',
        );
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return SafeArea(
      child: Column(
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(20, 0, 8, 8),
            child: Row(
              children: [
                Expanded(
                  child: Text(
                    widget.share.displayName,
                    style: Theme.of(context).textTheme.titleLarge,
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
                IconButton(
                  onPressed: () => Navigator.of(context).pop(),
                  tooltip: 'Close',
                  icon: Icon(MdiIcons.close),
                ),
              ],
            ),
          ),
          Expanded(child: _html == null ? _buildUnlock() : _buildDocument()),
        ],
      ),
    );
  }

  Widget _buildUnlock() {
    return SingleChildScrollView(
      padding: const EdgeInsets.all(20),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text(
            'Sealed by ${widget.share.grantedByDisplayName ?? widget.share.grantedByEmail ?? 'the workspace owner'}. Enter the password they shared out of band; it never leaves this device.',
            style: Theme.of(context).textTheme.bodyMedium?.copyWith(
              color: Theme.of(context).colorScheme.onSurfaceVariant,
            ),
          ),
          const SizedBox(height: 16),
          TextField(
            key: const ValueKey('confidential-open-password'),
            controller: _passwordController,
            autofocus: true,
            obscureText: true,
            autocorrect: false,
            enableSuggestions: false,
            enabled: !_busy,
            onSubmitted: (_) => _open(),
            onChanged: (_) => setState(() {}),
            decoration: const InputDecoration(labelText: 'Password'),
          ),
          const SizedBox(height: 16),
          FilledButton.icon(
            key: const ValueKey('confidential-open'),
            onPressed: _busy || _passwordController.text.isEmpty ? null : _open,
            icon: _busy
                ? const SizedBox(
                    width: 18,
                    height: 18,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  )
                : Icon(MdiIcons.lockOpenOutline),
            label: Text(_busy ? 'Opening…' : 'Open'),
          ),
          if (_error != null)
            Padding(
              padding: const EdgeInsets.only(top: 12),
              child: Semantics(
                liveRegion: true,
                child: Text(
                  _error!,
                  style: TextStyle(color: Theme.of(context).colorScheme.error),
                ),
              ),
            ),
        ],
      ),
    );
  }

  Widget _buildDocument() {
    return SingleChildScrollView(
      key: const ValueKey('confidential-document'),
      padding: const EdgeInsets.fromLTRB(20, 0, 20, 32),
      child: Html(
        data: _html!,
        style: {
          'body': Style(
            margin: Margins.zero,
            padding: HtmlPaddings.zero,
            fontSize: FontSize(16),
            lineHeight: const LineHeight(1.55),
          ),
        },
        onLinkTap: (url, _, _) {
          final uri = url == null ? null : Uri.tryParse(url);
          if (uri != null && (uri.isScheme('https') || uri.isScheme('http'))) {
            launchUrl(uri, mode: LaunchMode.externalApplication);
          }
        },
      ),
    );
  }
}
