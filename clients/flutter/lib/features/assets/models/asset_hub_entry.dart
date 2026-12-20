import '../../../data/models/node.dart';
import '../../../data/repositories/asset_repository.dart';
import '../../../domain/services/local_asset_store.dart';

enum AssetTypeFilter { all, image, audio, file }

enum AssetHubSort { edited, name, size }

class AssetHubEntry {
  const AssetHubEntry({required this.node, this.remote, this.local});

  final Node node;
  final Asset? remote;
  final LocalAssetInfo? local;

  String get id => node.uuid;
  String get filename {
    final metadataName = local?.originalName ?? remote?.filename;
    if (metadataName != null && metadataName.isNotEmpty) return metadataName;
    return node.displayName.isEmpty ? 'Untitled asset' : node.displayName;
  }

  String get mimeType =>
      local?.mimeType ?? remote?.mimeType ?? 'application/octet-stream';
  String get category => local?.category ?? remote?.category ?? 'file';
  int get sizeBytes => local?.sizeBytes ?? remote?.sizeBytes ?? 0;
  DateTime? get edited => DateTime.tryParse(
    node.updatedDate ?? node.writeDate ?? node.createDate ?? '',
  );

  bool matches(String query, AssetTypeFilter filter) {
    if (filter != AssetTypeFilter.all && filter.name != category) return false;
    final folded = query.trim().toLowerCase();
    if (folded.isEmpty) return true;
    return filename.toLowerCase().contains(folded) ||
        node.displayName.toLowerCase().contains(folded) ||
        mimeType.toLowerCase().contains(folded);
  }
}

List<AssetHubEntry> filterAndSortAssets(
  Iterable<AssetHubEntry> source, {
  required String query,
  required AssetTypeFilter filter,
  required AssetHubSort sort,
}) {
  final entries = source
      .where((entry) => entry.matches(query, filter))
      .toList();
  int compareText(String a, String b) =>
      a.toLowerCase().compareTo(b.toLowerCase());
  entries.sort((a, b) {
    final result = switch (sort) {
      AssetHubSort.edited => (b.edited?.millisecondsSinceEpoch ?? 0).compareTo(
        a.edited?.millisecondsSinceEpoch ?? 0,
      ),
      AssetHubSort.name => compareText(a.filename, b.filename),
      AssetHubSort.size => b.sizeBytes.compareTo(a.sizeBytes),
    };
    return result != 0 ? result : a.id.compareTo(b.id);
  });
  return entries;
}

String formatAssetSize(int bytes) {
  if (bytes < 1024) return '$bytes B';
  if (bytes < 1024 * 1024) return '${(bytes / 1024).toStringAsFixed(1)} KB';
  if (bytes < 1024 * 1024 * 1024) {
    return '${(bytes / (1024 * 1024)).toStringAsFixed(1)} MB';
  }
  return '${(bytes / (1024 * 1024 * 1024)).toStringAsFixed(1)} GB';
}
