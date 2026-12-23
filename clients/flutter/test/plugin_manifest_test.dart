import 'package:flutter_test/flutter_test.dart';
import 'package:notees/data/models/plugin_manifest.dart';

Map<String, dynamic> validManifest() => {
  'manifestVersion': 1,
  'id': 'com.example.research',
  'name': 'Research tools',
  'version': '1.2.3-rc.1+build',
  'description': 'Declared, inert capabilities',
  'author': 'Example',
  'capabilities': {
    'exportFormats': [
      {'id': 'dossier', 'label': 'Dossier', 'mime': 'text/markdown'},
    ],
    'importers': [
      {'id': 'notes', 'label': 'Notes', 'mime': 'text/plain', 'mode': 'file'},
    ],
    'commands': [
      {'id': 'review', 'label': 'Review'},
    ],
    'widgets': [
      {'id': 'summary', 'label': 'Summary'},
    ],
  },
  'entrypoint': 'lib/main.dart',
  'permissions': ['objects.read', 'network'],
};

void main() {
  test('valid manifests retain their data and summarize every capability', () {
    final manifest = parsePluginManifest(validManifest());
    expect(manifest.data['id'], 'com.example.research');
    expect(
      manifest.capabilitySummary,
      '1 export format · 1 importer · 1 command · 1 widget',
    );
  });

  test('strict grammar rejects unknown and malformed fields with paths', () {
    final input = validManifest()
      ..['extra'] = true
      ..['id'] = 'Com.Example'
      ..['version'] = '1.2'
      ..['entrypoint'] = '../secret'
      ..['permissions'] = ['shell'];
    (input['capabilities']
        as Map<String, dynamic>)['importers'] = <Map<String, String>>[
      {'id': 'bad', 'label': '', 'mime': 'x', 'mode': 'stream'},
    ];
    (input['capabilities'] as Map<String, dynamic>)['unexpected'] =
        <Map<String, String>>[];

    expect(
      () => parsePluginManifest(input),
      throwsA(
        isA<PluginManifestException>().having(
          (error) => error.issues,
          'issues',
          allOf([
            contains('extra: unknown key'),
            contains(
              'id: expected a lowercase reverse-domain id (com.example.notes) or a UUID',
            ),
            contains(
              'version: expected a semver 2.0.0 version (1.2.3, 1.2.3-rc.1, 1.2.3+build)',
            ),
            contains('entrypoint: path traversal is not allowed'),
            contains('permissions.0: unknown permission'),
            contains('capabilities.unexpected: unknown key'),
            contains(
              'capabilities.importers.0.mode: expected "file" or "text"',
            ),
          ]),
        ),
      ),
    );
  });
}
