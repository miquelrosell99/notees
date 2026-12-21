import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/data/local/app_database.dart';

/// The desktop store (audit N6): on a desktop target the REAL open path
/// rides sqflite_common_ffi — this pin opens the actual v51 schema through
/// it (no debugDatabaseFactory), proving the ffi branch and the full create
/// ladder run on desktop. Plaintext at rest is the documented dev-vehicle
/// posture (AppDatabase.isSupported).
///
/// The platform rides the override seam (the audit harness's pattern):
/// flutter's test binding reports android by default.
void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  setUpAll(() => debugDefaultTargetPlatformOverride = TargetPlatform.linux);
  tearDownAll(() => debugDefaultTargetPlatformOverride = null);

  test('the desktop open path creates the v51 schema through ffi', () async {
    // The test host reports linux — a desktop target must be "supported".
    expect(AppDatabase.isSupported, isTrue);

    final dir = Directory(
      '/tmp/notees-desktop-open-test-${DateTime.now().microsecondsSinceEpoch}',
    )..createSync(recursive: true);
    addTearDown(() {
      AppDatabase.reset();
      dir.deleteSync(recursive: true);
    });
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(
          const MethodChannel('plugins.flutter.io/path_provider'),
          (call) async => dir.path,
        );

    final db = AppDatabase();
    final database = await db.database;
    final version = await database.rawQuery('PRAGMA user_version');
    expect(version.single['user_version'], 52);

    // Tables from the far end of the create ladder — every step ran.
    final tables = await database.rawQuery(
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('pending_asset', 'node_text_crdt', 'node_asset')",
    );
    expect(tables, hasLength(3));
    await db.close();
  });
}
