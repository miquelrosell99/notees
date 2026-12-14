import 'dart:async';

import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../../../core/crypto/crypto_custody.dart';
import '../../../core/crypto/recipient_custody.dart' as recipient;
import '../../../data/repositories/recipient_repository.dart';
import '../../../shared/widgets/fleet_card.dart';
import '../providers/auth_provider.dart';

class FingerprintVerificationRow extends StatelessWidget {
  const FingerprintVerificationRow({
    super.key,
    required this.label,
    required this.fingerprint,
    required this.verified,
    required this.onVerify,
  });

  final String label;
  final String fingerprint;
  final bool verified;
  final VoidCallback onVerify;

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(label, style: Theme.of(context).textTheme.labelLarge),
        const SizedBox(height: 4),
        SelectableText(
          fingerprint,
          key: ValueKey('fingerprint-$label'),
          style: Theme.of(context).textTheme.bodySmall,
        ),
        const SizedBox(height: 8),
        Row(
          children: [
            Text(verified ? 'Verified' : 'Unverified'),
            if (!verified) ...[
              const SizedBox(width: 12),
              TextButton(
                onPressed: onVerify,
                child: const Text('Verify fingerprint'),
              ),
            ],
          ],
        ),
      ],
    );
  }
}

class InvitationPendingCard extends StatelessWidget {
  const InvitationPendingCard({
    super.key,
    required this.invitation,
    required this.inviterFingerprint,
    required this.verified,
    required this.busy,
    required this.onVerify,
    required this.onAccept,
  });

  final WorkspaceInvitation invitation;
  final String inviterFingerprint;
  final bool verified;
  final bool busy;
  final VoidCallback onVerify;
  final VoidCallback onAccept;

  @override
  Widget build(BuildContext context) {
    return FleetCard(
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              '${invitation.workspaceId} · ${invitation.role}',
              style: Theme.of(context).textTheme.titleMedium,
            ),
            const SizedBox(height: 4),
            Text(
              invitation.needsHandoff
                  ? 'Waiting for the owner to hand off your key.'
                  : 'Key handoff is ready.',
            ),
            const SizedBox(height: 12),
            FingerprintVerificationRow(
              label: 'Inviter fingerprint',
              fingerprint: inviterFingerprint,
              verified: verified,
              onVerify: onVerify,
            ),
            const SizedBox(height: 12),
            FilledButton(
              onPressed: busy || invitation.needsHandoff || !verified
                  ? null
                  : onAccept,
              child: Text(busy ? 'Accepting…' : 'Accept'),
            ),
          ],
        ),
      ),
    );
  }
}

class RecipientSharingSection extends StatefulWidget {
  const RecipientSharingSection({super.key});

  @override
  State<RecipientSharingSection> createState() =>
      _RecipientSharingSectionState();
}

class _RecipientSharingSectionState extends State<RecipientSharingSection> {
  recipient.AccountIdentityHandle? _identity;
  List<WorkspaceInvitation> _invitations = const [];
  final _inviterIdentities = <String, AccountPublicIdentity>{};
  final _verified = <String, bool>{};
  String? _acceptingId;
  String? _error;
  String? _notice;
  bool _loading = true;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  String _verificationKey(AuthProvider auth, String userId) =>
      'verified_fingerprint_${auth.activeServer?.id}_$userId';

  bool _isVerified(AuthProvider auth, String userId, String fingerprint) =>
      auth.prefs.getString(_verificationKey(auth, userId)) == fingerprint;

  Future<void> _load() async {
    final auth = context.read<AuthProvider>();
    final dio = auth.dio;
    final master = currentMasterKey();
    if (dio == null || master == null) {
      if (mounted) {
        setState(() {
          _loading = false;
          _error = 'Unlock the account to load your encryption identity.';
        });
      }
      return;
    }
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final identity = await recipient.ensureAccountIdentity(
        master,
        dio,
        userId: auth.user?.uuid,
      );
      final invitations = await RecipientRepository(
        dio: dio,
      ).incomingInvitations();
      final inviterIdentities = <String, AccountPublicIdentity>{};
      for (final invitation in invitations) {
        inviterIdentities[invitation.createdBy] =
            await RecipientRepository(dio: dio).userPublicIdentity(
          invitation.createdBy,
        );
      }
      if (!mounted) return;
      setState(() {
        _identity = identity;
        _invitations = invitations;
        _inviterIdentities
          ..clear()
          ..addAll(inviterIdentities);
        for (final entry in inviterIdentities.entries) {
          _verified[entry.key] = _isVerified(
            auth,
            entry.key,
            entry.value.fingerprint,
          );
        }
        _verified[identity.userId] = _isVerified(
          auth,
          identity.userId,
          identity.fingerprint,
        );
        _loading = false;
      });
    } catch (error) {
      if (mounted) {
        setState(() {
          _error = error.toString();
          _loading = false;
        });
      }
    }
  }

  void _verify(String userId, String fingerprint) {
    final auth = context.read<AuthProvider>();
    unawaited(auth.prefs.setString(_verificationKey(auth, userId), fingerprint));
    setState(() => _verified[userId] = true);
  }

  Future<void> _accept(WorkspaceInvitation invitation) async {
    final auth = context.read<AuthProvider>();
    final dio = auth.dio;
    final master = currentMasterKey();
    if (dio == null || master == null || _acceptingId != null) return;
    HapticFeedback.lightImpact();
    setState(() {
      _acceptingId = invitation.id;
      _error = null;
      _notice = null;
    });
    try {
      await recipient.acceptWorkspaceInvitation(master, dio, invitation);
      await auth.refreshWorkspaces();
      if (!mounted) return;
      setState(() => _notice = 'Workspace invitation accepted.');
      await _load();
    } catch (error) {
      if (mounted) setState(() => _error = error.toString());
    } finally {
      if (mounted) setState(() => _acceptingId = null);
    }
  }

  @override
  Widget build(BuildContext context) {
    if (_loading) {
      return const Padding(
        padding: EdgeInsets.all(16),
        child: Center(child: CircularProgressIndicator()),
      );
    }
    final identity = _identity;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        FleetCard(
          child: Padding(
            padding: const EdgeInsets.all(16),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  'Encryption identity',
                  style: Theme.of(context).textTheme.titleMedium,
                ),
                const SizedBox(height: 8),
                const Text(
                  'Compare fingerprints through a trusted channel before accepting a workspace key.',
                ),
                if (identity != null) ...[
                  const SizedBox(height: 12),
                  FingerprintVerificationRow(
                    label: 'Your public fingerprint',
                    fingerprint: identity.fingerprint,
                    verified: _verified[identity.userId] == true,
                    onVerify: () => _verify(
                      identity.userId,
                      identity.fingerprint,
                    ),
                  ),
                ],
              ],
            ),
          ),
        ),
        const SizedBox(height: 12),
        if (_error != null) ...[
          Text(
            _error!,
            style: TextStyle(color: Theme.of(context).colorScheme.error),
          ),
          const SizedBox(height: 12),
        ],
        if (_notice != null) ...[
          Text(_notice!),
          const SizedBox(height: 12),
        ],
        Text(
          'Incoming invitations',
          style: Theme.of(context).textTheme.titleMedium,
        ),
        const SizedBox(height: 8),
        if (_invitations.isEmpty) const Text('No incoming invitations.'),
        for (final invitation in _invitations) ...[
          InvitationPendingCard(
            invitation: invitation,
            inviterFingerprint:
                _inviterIdentities[invitation.createdBy]?.fingerprint ?? '',
            verified: _verified[invitation.createdBy] == true,
            busy: _acceptingId == invitation.id,
            onVerify: () {
              final identity = _inviterIdentities[invitation.createdBy];
              if (identity != null) {
                _verify(identity.userId, identity.fingerprint);
              }
            },
            onAccept: () => _accept(invitation),
          ),
          const SizedBox(height: 12),
        ],
      ],
    );
  }
}
