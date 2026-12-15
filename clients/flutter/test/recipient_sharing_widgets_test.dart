import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/data/repositories/recipient_repository.dart';
import 'package:notees/domain/models/relay/recipient_crypto.dart';
import 'package:notees/features/auth/widgets/recipient_sharing_section.dart';

void main() {
  const fingerprint = 'xx0BcA-wMohw8atYDJOe6peGModklG2wRHBlXHMvl0M';

  testWidgets('fingerprint shows unverified state and explicit verification',
      (tester) async {
    var verified = false;
    await tester.pumpWidget(
      MaterialApp(
        home: StatefulBuilder(
          builder: (context, setState) => Scaffold(
            body: FingerprintVerificationRow(
              label: 'Inviter fingerprint',
              fingerprint: fingerprint,
              verified: verified,
              onVerify: () => setState(() => verified = true),
            ),
          ),
        ),
      ),
    );

    expect(find.text(fingerprint), findsOneWidget);
    expect(find.text('Unverified'), findsOneWidget);
    expect(find.text('Verified'), findsNothing);
    await tester.tap(find.text('Verify fingerprint'));
    await tester.pump();
    expect(find.text('Verified'), findsOneWidget);
    expect(find.text('Unverified'), findsNothing);
    expect(find.text('Verify fingerprint'), findsNothing);
  });

  testWidgets('invitation exposes handoff pending, ready, and accepting states',
      (tester) async {
    final pending = _invitation(status: 'awaiting-key');
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: InvitationPendingCard(
            invitation: pending,
            inviterFingerprint: fingerprint,
            verified: true,
            busy: false,
            onVerify: () {},
            onAccept: () {},
          ),
        ),
      ),
    );
    expect(find.text('Waiting for the owner to hand off your key.'), findsOneWidget);
    final pendingButton = tester.widget<FilledButton>(
      find.widgetWithText(FilledButton, 'Accept'),
    );
    expect(pendingButton.onPressed, isNull);

    var accepted = 0;
    final ready = _invitation(status: 'pending', includeWrap: true);
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: InvitationPendingCard(
            invitation: ready,
            inviterFingerprint: fingerprint,
            verified: true,
            busy: false,
            onVerify: () {},
            onAccept: () => accepted++,
          ),
        ),
      ),
    );
    expect(find.text('Key handoff is ready.'), findsOneWidget);
    await tester.tap(find.text('Accept'));
    expect(accepted, 1);

    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: InvitationPendingCard(
            invitation: ready,
            inviterFingerprint: fingerprint,
            verified: true,
            busy: true,
            onVerify: () {},
            onAccept: () {},
          ),
        ),
      ),
    );
    expect(find.text('Accepting…'), findsOneWidget);
    final acceptingButton = tester.widget<FilledButton>(
      find.widgetWithText(FilledButton, 'Accepting…'),
    );
    expect(acceptingButton.onPressed, isNull);
  });
}

WorkspaceInvitation _invitation({
  required String status,
  bool includeWrap = false,
}) {
  const publicJwk = AccountAgreementPublicJwk(x: 'x', y: 'y');
  return WorkspaceInvitation(
    id: 'invite-1',
    workspaceId: '10000000-0000-4000-8000-000000000001',
    email: 'reader@example.com',
    recipientUserId: '30000000-0000-4000-8000-000000000001',
    role: 'editor',
    status: status,
    createdBy: 'owner-id',
    createdAt: 0,
    updatedAt: 0,
    wraps: includeWrap
        ? const [RecipientWorkspaceKeyWrap(
            suite: recipientWrapSuite,
            version: 1,
            workspaceId: '10000000-0000-4000-8000-000000000001',
            recipientId: '30000000-0000-4000-8000-000000000001',
            keyEpoch: 0,
            ephemeralPublicJwk: publicJwk,
            salt: 'salt',
            sealedKey: 'sealed',
          )]
        : const [],
  );
}
