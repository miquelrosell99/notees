import 'package:notees/data/local/app_database.dart';

/// Seeds one node row directly into the derived cache (no outbox row, no
/// push) so interactive-write specs can exercise the write path against an
/// existing node — the fail-loud local-guard contract rethrows on writes
/// whose target the projection does not carry.
Future<void> seedCachedNode(
  AppDatabase database, {
  required String uuid,
  bool isPage = true,
}) async {
  final db = await database.database;
  await db.insert('node_cache', {
    'uuid': uuid,
    'name': '[]',
    'parent_uuid': null,
    'classes_uuid': '[]',
    'is_page': isPage ? 1 : 0,
    'payload': '{"uuid": "$uuid", "name": "[]", "is_page": $isPage, '
        '"is_embedded": ${!isPage}}',
    'synced_at': 1,
  });
}
