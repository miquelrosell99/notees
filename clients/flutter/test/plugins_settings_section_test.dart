import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/data/models/plugin_manifest.dart';
import 'package:notees/features/settings/widgets/plugins_settings_section.dart';

void main() {
  testWidgets('settings validates, installs, toggles, and uninstalls', (
    tester,
  ) async {
    var plugins = <PluginListEntry>[];
    var installs = 0;
    String? enabledId;
    bool? enabledValue;
    String? uninstalledId;
    PluginListEntry entry(bool enabled) => PluginListEntry(
      id: 'com.example.research',
      version: '1.2.3',
      name: 'Research tools',
      manifest: parsePluginManifest(const {
        'manifestVersion': 1,
        'id': 'com.example.research',
        'name': 'Research tools',
        'version': '1.2.3',
        'capabilities': {
          'commands': [
            {'id': 'review', 'label': 'Review'},
          ],
        },
      }),
      enabled: enabled,
      installedAt: 1000,
    );
    final manifestJson = jsonEncode({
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

    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SingleChildScrollView(
            child: PluginsSettingsSection(
              listLoader: () async => plugins,
              installer: (manifest) async {
                installs++;
                final installed = entry(false);
                plugins = [installed];
                return (plugin: installed, alreadyInstalled: false);
              },
              enabledSetter: (id, enabled) async {
                enabledId = id;
                enabledValue = enabled;
                plugins = [entry(enabled)];
              },
              uninstaller: (id) async {
                uninstalledId = id;
                plugins = [];
              },
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('No plugins installed'), findsOneWidget);

    await tester.enterText(
      find.byKey(const ValueKey('plugin-manifest-paste')),
      '{',
    );
    await tester.ensureVisible(find.byKey(const ValueKey('plugin-install')));
    await tester.pump();
    expect(
      tester
          .widget<FilledButton>(find.byKey(const ValueKey('plugin-install')))
          .onPressed,
      isNotNull,
    );
    await tester.tap(find.byKey(const ValueKey('plugin-install')));
    await tester.pumpAndSettle();
    expect(find.text('The pasted text is not valid JSON.'), findsOneWidget);
    expect(installs, 0);

    await tester.enterText(
      find.byKey(const ValueKey('plugin-manifest-paste')),
      jsonEncode({
        ...jsonDecode(manifestJson) as Map<String, dynamic>,
        'extra': 1,
      }),
    );
    await tester.ensureVisible(find.byKey(const ValueKey('plugin-install')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('plugin-install')));
    await tester.pumpAndSettle();
    expect(find.text('extra: unknown key'), findsOneWidget);
    expect(installs, 0);

    await tester.enterText(
      find.byKey(const ValueKey('plugin-manifest-paste')),
      manifestJson,
    );
    await tester.ensureVisible(find.byKey(const ValueKey('plugin-install')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('plugin-install')));
    await tester.pumpAndSettle();
    expect(installs, 1);
    expect(find.text('Installed "Research tools" 1.2.3.'), findsOneWidget);
    expect(find.text('Research tools 1.2.3'), findsOneWidget);
    expect(find.text('com.example.research — 1 command'), findsOneWidget);

    await tester.tap(
      find.byKey(const ValueKey('plugin-enabled-com.example.research')),
    );
    await tester.pumpAndSettle();
    expect(enabledId, 'com.example.research');
    expect(enabledValue, isTrue);

    await tester.tap(
      find.byKey(const ValueKey('plugin-uninstall-com.example.research')),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('plugin-uninstall-confirm')));
    await tester.pumpAndSettle();
    expect(uninstalledId, 'com.example.research');
    expect(find.text('No plugins installed'), findsOneWidget);
  });
}
