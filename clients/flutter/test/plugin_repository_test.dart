import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/data/models/plugin_manifest.dart';
import 'package:notees/data/repositories/plugin_repository.dart';

void main() {
  test('registry lifecycle uses the admin API with manifest JSON', () async {
    final manifest = parsePluginManifest(const {
      'manifestVersion': 1,
      'id': 'com.example.research',
      'name': 'Research tools',
      'version': '1.2.3',
      'capabilities': {
        'commands': [
          {'id': 'review', 'label': 'Review'},
        ],
      },
    });
    final row = {
      'id': 'com.example.research',
      'version': '1.2.3',
      'name': 'Research tools',
      'description': null,
      'author': null,
      'manifest': manifest.data,
      'enabled': false,
      'installedAt': 1000,
    };
    final requests = <RequestOptions>[];
    final dio = Dio(BaseOptions(baseUrl: 'https://notees.example.com/api'));
    dio.interceptors.add(
      InterceptorsWrapper(
        onRequest: (options, handler) {
          requests.add(options);
          handler.resolve(
            Response(
              requestOptions: options,
              data: switch ((options.method, options.path)) {
                ('GET', '/plugins') => {
                  'plugins': [row],
                },
                ('POST', '/plugins') => {
                  'plugin': row,
                  'alreadyInstalled': false,
                },
                ('POST', '/plugins/com.example.research/enabled') => {
                  'plugins': [
                    {...row, 'enabled': true},
                  ],
                },
                ('DELETE', '/plugins/com.example.research') => {'ok': true},
                _ => throw StateError(
                  'Unexpected ${options.method} ${options.path}',
                ),
              },
            ),
          );
        },
      ),
    );
    final repository = PluginRepository(dio: dio);

    expect((await repository.list()).single.id, 'com.example.research');
    final installed = await repository.install(manifest);
    expect(installed.alreadyInstalled, isFalse);
    expect(installed.plugin.manifest.capabilitySummary, '1 command');
    await repository.setEnabled('com.example.research', true);
    await repository.uninstall('com.example.research');

    expect(requests.map((request) => request.method), [
      'GET',
      'POST',
      'POST',
      'DELETE',
    ]);
    expect(requests[1].data, manifest.data);
    expect(requests[2].data, {'enabled': true});
  });
}
