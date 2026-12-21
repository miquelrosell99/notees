import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../../../data/repositories/share_repository.dart';
import '../../../shared/widgets/empty_state.dart';
import '../../auth/providers/auth_provider.dart';
import '../widgets/confidential_share_view.dart';

class SharesScreen extends StatefulWidget {
  const SharesScreen({super.key});

  @override
  State<SharesScreen> createState() => _SharesScreenState();
}

class _SharesScreenState extends State<SharesScreen> {
  List<ConfidentialShareEntry> _shares = const [];
  bool _loading = true;
  String? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    final auth = context.read<AuthProvider>();
    if (auth.dio == null) return;
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final shares = await ShareRepository(
        dio: auth.dio!,
      ).fetchConfidentialInbox();
      if (mounted) setState(() => _shares = shares);
    } catch (error) {
      if (mounted) setState(() => _error = error.toString());
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Shares')),
      body: RefreshIndicator(
        onRefresh: _load,
        child: ListView(
          physics: const AlwaysScrollableScrollPhysics(),
          padding: const EdgeInsets.all(16),
          children: [
            Center(
              child: ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: 760),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    Text(
                      'Shared with me',
                      style: Theme.of(context).textTheme.titleMedium,
                    ),
                    const SizedBox(height: 4),
                    Text(
                      'Password-sealed snapshots addressed to your account. Decryption happens on this device.',
                      style: Theme.of(context).textTheme.bodySmall?.copyWith(
                        color: Theme.of(context).colorScheme.onSurfaceVariant,
                      ),
                    ),
                    const SizedBox(height: 16),
                    if (_loading)
                      const Padding(
                        padding: EdgeInsets.all(32),
                        child: Center(child: CircularProgressIndicator()),
                      )
                    else if (_error != null)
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
                      )
                    else if (_shares.isEmpty)
                      EmptyState(
                        icon: MdiIcons.lockOutline,
                        title: 'No confidential shares',
                        subtitle:
                            'Snapshots shared with this account will appear here.',
                      )
                    else
                      for (final share in _shares)
                        Card(
                          key: ValueKey('confidential-share-${share.id}'),
                          child: ListTile(
                            leading: Icon(MdiIcons.lockOutline),
                            title: Text(share.displayName),
                            subtitle: Text(
                              'From ${share.grantedByDisplayName ?? share.grantedByEmail ?? 'workspace owner'}'
                              '${share.maxAccesses != null ? ' · ${share.accessCount}/${share.maxAccesses} views' : ''}',
                            ),
                            trailing: Icon(MdiIcons.chevronRight),
                            onTap: () =>
                                ConfidentialShareView.show(context, share),
                          ),
                        ),
                  ],
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
