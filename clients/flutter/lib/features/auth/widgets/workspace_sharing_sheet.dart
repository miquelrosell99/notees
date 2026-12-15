import 'package:dio/dio.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter/services.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';

import '../../../core/crypto/crypto_custody.dart';
import '../../../data/repositories/relay_client.dart';
import '../../../domain/models/relay/payload_crypto.dart';

/// Shows the signed-in account's X25519 public key (selectable + copyable).
class AccountEncryptionCard extends StatefulWidget {
  const AccountEncryptionCard({super.key, required this.dio});

  final Dio? dio;

  @override
  State<AccountEncryptionCard> createState() => _AccountEncryptionCardState();
}

class _AccountEncryptionCardState extends State<AccountEncryptionCard> {
  String? _publicKey;
  String? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    final dio = widget.dio;
    final master = currentMasterKey();
    if (dio == null || master == null) return;
    try {
      final seed = await ensureAccountPrivateSeed(RelayClient(dio: dio), master);
      final encoded = b64uEncode(await publicKeyFromPrivate(seed));
      if (mounted) setState(() => _publicKey = encoded);
    } catch (error) {
      if (mounted) setState(() => _error = '$error');
    }
  }

  @override
  Widget build(BuildContext context) {
    if (widget.dio == null || currentMasterKey() == null) return const SizedBox.shrink();
    final text = _error ?? _publicKey ?? 'Loading encryption key…';
    return Card(
      margin: EdgeInsets.zero,
      elevation: 0,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(20),
        side: BorderSide(color: Theme.of(context).colorScheme.outline.withAlpha(26)),
      ),
      child: ListTile(
        leading: Icon(MdiIcons.keyOutline),
        title: const Text('Your X25519 public key'),
        subtitle: SelectableText(text, style: const TextStyle(fontFamily: 'monospace', fontSize: 12)),
        trailing: _publicKey == null
            ? null
            : IconButton(
                icon: Icon(MdiIcons.contentCopy),
                tooltip: 'Copy public key',
                onPressed: () => Clipboard.setData(ClipboardData(text: _publicKey!)),
              ),
      ),
    );
  }
}

/// Owner/member management sheet: invite by email (sealing every epoch key to
/// the invitee's X25519 public key), rotate the workspace key, or remove &
/// rotate in one atomic step.
class WorkspaceSharingSheet extends StatefulWidget {
  const WorkspaceSharingSheet({
    super.key,
    required this.dio,
    required this.workspaceId,
    required this.workspaceName,
  });

  final Dio dio;
  final String workspaceId;
  final String workspaceName;

  @override
  State<WorkspaceSharingSheet> createState() => _WorkspaceSharingSheetState();
}

class _WorkspaceSharingSheetState extends State<WorkspaceSharingSheet> {
  final _emailController = TextEditingController();
  String _role = 'editor';
  List<Map<String, dynamic>>? _members;
  int _activeEpoch = 0;
  String? _selfId;
  String? _message;
  bool _busy = false;

  RelayClient get _relay => RelayClient(dio: widget.dio);

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    _emailController.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    setState(() => _busy = true);
    try {
      final me = await widget.dio.get<Map<String, dynamic>>('/auth/me');
      final data = await _relay.listWorkspaceMembers(widget.workspaceId);
      if (!mounted) return;
      setState(() {
        _selfId = me.data!['id'] as String;
        _members = (data['members'] as List).cast<Map<String, dynamic>>();
        _activeEpoch = (data['activeEpoch'] as num).toInt();
        _busy = false;
      });
    } catch (error) {
      if (mounted) setState(() => _message = '$error');
    }
  }

  Future<void> _run(Future<String> Function() action) async {
    setState(() {
      _busy = true;
      _message = null;
    });
    try {
      final message = await action();
      await _load();
      if (mounted) setState(() => _message = message);
    } catch (error) {
      if (mounted) setState(() => _message = '$error');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<String> _invite() async {
    final master = currentMasterKey();
    if (master == null) throw StateError('Sign in with your password to manage keys.');
    final email = _emailController.text.trim();
    await ensureAccountPrivateSeed(_relay, master);
    final target = await _relay.lookupUser(email);
    final publicKey = target['keyPublic'] as String?;
    if (publicKey == null) {
      throw StateError('${target['email']} has no account keypair yet — ask them to sign in once first.');
    }
    final keyring = await _relay.fetchWorkspaceKeyring(widget.workspaceId);
    final rows = (keyring?['keys'] as List?)?.cast<Map<String, dynamic>>() ?? const [];
    if (rows.isEmpty) throw StateError('This workspace has no readable keyring.');
    final recipient = b64uDecode(publicKey);
    final keys = <Map<String, dynamic>>[];
    for (final row in rows) {
      final epochKey = await unwrapWorkspaceKey(master, row['wrappedKey'] as String);
      keys.add({
        'epoch': (row['epoch'] as num).toInt(),
        'wrappedKey': await sealKeyForPublicKey(recipient, await epochKey.extractBytes()),
      });
    }
    await _relay.inviteWorkspaceMember(
      workspaceId: widget.workspaceId,
      email: target['email'] as String,
      role: _role,
      keys: keys,
    );
    _emailController.clear();
    return 'Invited ${target['email']} as $_role (${keys.length} epoch key(s) sealed).';
  }

  Future<String> _rotate({String? removeUserId}) async {
    final master = currentMasterKey();
    final selfId = _selfId;
    if (master == null || selfId == null) throw StateError('Sign in with your password to manage keys.');
    await ensureAccountPrivateSeed(_relay, master);
    final nextKey = generateWorkspaceKey();
    final nextBytes = await nextKey.extractBytes();
    final wraps = <Map<String, String>>[];
    for (final member in _members ?? const <Map<String, dynamic>>[]) {
      final userId = member['userId'] as String;
      if (userId == removeUserId) continue;
      final publicKey = member['keyPublic'] as String?;
      if (publicKey == null) throw StateError('${member['email']} has no account keypair yet.');
      wraps.add({
        'userId': userId,
        'wrappedKey': userId == selfId
            ? await wrapWorkspaceKey(master, nextKey)
            : await sealKeyForPublicKey(b64uDecode(publicKey), nextBytes),
      });
    }
    final epoch = removeUserId == null
        ? await _relay.rotateWorkspaceKeys(workspaceId: widget.workspaceId, keys: wraps)
        : await _relay.removeWorkspaceMember(workspaceId: widget.workspaceId, userId: removeUserId, keys: wraps);
    cacheWorkspaceKey(widget.workspaceId, nextKey, keyEpoch: epoch);
    return removeUserId == null ? 'Rotated to epoch $epoch.' : 'Member removed; rotated to epoch $epoch.';
  }

  @override
  Widget build(BuildContext context) {
    final members = _members;
    return SafeArea(
      child: Padding(
        padding: EdgeInsets.only(
          left: 20,
          right: 20,
          bottom: MediaQuery.of(context).viewInsets.bottom + 20,
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text('Share "${widget.workspaceName}"', style: Theme.of(context).textTheme.titleLarge),
            const SizedBox(height: 4),
            Text('Active key epoch: $_activeEpoch', style: Theme.of(context).textTheme.bodySmall),
            const SizedBox(height: 12),
            if (members == null)
              const Center(child: Padding(padding: EdgeInsets.all(16), child: CircularProgressIndicator()))
            else
              Flexible(
                child: ListView(
                  shrinkWrap: true,
                  children: [
                    for (final member in members)
                      ListTile(
                        contentPadding: EdgeInsets.zero,
                        leading: Icon(member['role'] == 'owner' ? MdiIcons.accountKey : MdiIcons.accountOutline),
                        title: Text('${member['displayName'] ?? member['email']}'),
                        subtitle: Text('${member['email']} · ${member['role']}'),
                        trailing: member['userId'] == _selfId
                            ? null
                            : TextButton(
                                onPressed: _busy ? null : () => _run(() => _rotate(removeUserId: member['userId'] as String)),
                                child: const Text('Remove & rotate'),
                              ),
                      ),
                  ],
                ),
              ),
            const SizedBox(height: 8),
            TextField(
              controller: _emailController,
              keyboardType: TextInputType.emailAddress,
              decoration: const InputDecoration(labelText: 'Invite by email', border: OutlineInputBorder()),
            ),
            const SizedBox(height: 8),
            Row(
              children: [
                Expanded(
                  child: DropdownButtonFormField<String>(
                    initialValue: _role,
                    decoration: const InputDecoration(border: OutlineInputBorder()),
                    items: const [
                      DropdownMenuItem(value: 'editor', child: Text('Editor')),
                      DropdownMenuItem(value: 'member', child: Text('Restricted member')),
                      DropdownMenuItem(value: 'owner', child: Text('Owner')),
                    ],
                    onChanged: (value) => setState(() => _role = value ?? 'editor'),
                  ),
                ),
                const SizedBox(width: 8),
                FilledButton(
                  onPressed: _busy ? null : () => _run(_invite),
                  child: const Text('Invite'),
                ),
              ],
            ),
            const SizedBox(height: 8),
            OutlinedButton.icon(
              onPressed: _busy ? null : () => _run(_rotate),
              icon: Icon(MdiIcons.refresh),
              label: const Text('Rotate workspace key'),
            ),
            if (_busy) const LinearProgressIndicator(),
            if (_message != null)
              Padding(
                padding: const EdgeInsets.only(top: 8),
                child: Text(_message!, style: Theme.of(context).textTheme.bodySmall),
              ),
          ],
        ),
      ),
    );
  }
}
