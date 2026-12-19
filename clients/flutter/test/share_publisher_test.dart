import 'dart:convert';

import 'package:cryptography/cryptography.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/data/models/node.dart';
import 'package:notees/domain/models/relay/payload_crypto.dart';
import 'package:notees/domain/services/share_publisher.dart';

void main() {
  const workspaceId = 'workspace-1';
  const nodeId = 'node-1';

  test('sealed snapshots use the web viewer envelope and AAD', () async {
    final sealed = await sealShareSnapshot(
      workspaceId: workspaceId,
      nodeId: nodeId,
      sourceRevision: 42,
      sealedAt: 123456,
      html: '<h1>Shared</h1>',
      keyBytes: List<int>.generate(32, (index) => index),
      ivBytes: List<int>.generate(12, (index) => index + 32),
    );
    final envelope = jsonDecode(sealed.artifact) as Map<String, dynamic>;
    expect(envelope, {
      'version': 2,
      'workspaceId': workspaceId,
      'nodeId': nodeId,
      'sourceRevision': 42,
      'sealedAt': 123456,
      'data': envelope['data'],
    });

    final raw = b64uDecode(envelope['data'] as String);
    expect(raw.sublist(0, 12), List<int>.generate(12, (index) => index + 32));
    expect(raw.length, 12 + 16 + utf8.encode('<h1>Shared</h1>').length);
    final plain = await AesGcm.with256bits().decrypt(
      SecretBox(
        raw.sublist(28),
        nonce: raw.sublist(0, 12),
        mac: Mac(raw.sublist(12, 28)),
      ),
      secretKey: SecretKey(List<int>.generate(32, (index) => index)),
      aad: utf8.encode(
        shareArtifactAad(
          workspaceId: workspaceId,
          nodeId: nodeId,
          sourceRevision: 42,
          sealedAt: 123456,
        ),
      ),
    );
    expect(utf8.decode(plain), '<h1>Shared</h1>');
    expect(sealed.key, isNot(contains('=')));
  });

  test(
    'snapshot HTML escapes content and redacts out-of-subtree references',
    () {
      final root = Node(
        id: 1,
        uuid: '00000000-0000-7000-8000-000000000001',
        name: 'Root <script>alert(1)</script>',
        displayName: 'Root <script>alert(1)</script>',
        children: [
          Node(
            id: 2,
            uuid: 'child',
            name: jsonEncode([
              {'type': 'text', 'text': 'Visible child'},
              {
                'type': 'mention',
                'targetNodeId': '00000000-0000-7000-8000-000000000001',
                'customLabel': 'Root title',
              },
              {
                'type': 'mention',
                'targetNodeId': '00000000-0000-7000-8000-000000000002',
                'customLabel': 'Secret title',
              },
            ]),
            displayName: 'Visible child',
          ),
        ],
      );

      final html = renderShareSnapshotHtml(root);

      expect(html, contains('Visible child'));
      expect(html, contains('Root title'));
      expect(html, contains('[Private reference]'));
      expect(html, isNot(contains('00000000-0000-7000-8000-000000000002')));
      expect(html, isNot(contains('Secret title')));
      expect(html, isNot(contains('<script>alert(1)</script>')));
      expect(html, contains('&lt;script&gt;'));
      expect(html, isNot(contains('<script src')));
    },
  );
}
