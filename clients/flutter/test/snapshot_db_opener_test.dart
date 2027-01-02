import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/data/repositories/node_cache_repository.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

void main() {
  test(
    'snapshotDbOpener opens plaintext snapshot DBs via ffi on desktop platforms',
    () async {
      sqfliteFfiInit();
      final dir = await Directory.systemTemp.createTemp('snapshot_opener_test');
      addTearDown(() async {
        await dir.delete(recursive: true);
      });

      for (final platform in [
        TargetPlatform.linux,
        TargetPlatform.windows,
        TargetPlatform.macOS,
      ]) {
        debugDefaultTargetPlatformOverride = platform;
        try {
          final path = '${dir.path}/snapshot_${platform.name}.db';
          final db = await NodeCacheRepository.snapshotDbOpener(path);
          await db.execute(
            'CREATE TABLE probe (id INTEGER PRIMARY KEY, name TEXT)',
          );
          await db.insert('probe', {'name': 'ok'});
          final rows = await db.query('probe');
          expect(rows.single['name'], 'ok', reason: platform.name);
          await db.close();
        } finally {
          debugDefaultTargetPlatformOverride = null;
        }
      }
    },
  );
}
