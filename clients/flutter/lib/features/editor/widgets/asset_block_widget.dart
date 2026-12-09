import 'dart:async';
import 'dart:io';
import 'dart:typed_data';

import 'package:dio/dio.dart';
import 'package:material_ui/material_ui.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import '../../record/audio_player_bar.dart';
import '../../record/audio_player_controller.dart' show AudioPlayerController;
import '../../record/bookmark_convention.dart';
import '../../record/audio_player_controller.dart';
import 'package:path_provider/path_provider.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../../data/repositories/asset_repository.dart';
import '../../../core/utils/ast_builder.dart';
import '../../../data/repositories/node_repository.dart';
import '../../../domain/models/relay/operation_payloads.dart';
import '../../../domain/services/sync_v2_service.dart';
import '../../../domain/services/local_asset_store.dart';

/// Renders an asset block inside the native editor.
///
/// Assets captured in local (serverless) mode are stored on-device in the
/// [LocalAssetStore] keyed by content hash and rendered from disk. Otherwise
/// images are downloaded through the authenticated Dio client and shown from
/// memory, audio files are downloaded to a temporary file and opened with the
/// system player, and other files show a generic tile.
class AssetBlockWidget extends StatefulWidget {
  const AssetBlockWidget({
    super.key,
    required this.dio,
    required this.uuid,
    this.filename,
    this.syncService,
  });

  final Dio dio;
  final String uuid;
  final String? filename;

  /// The sync service, when the platform has the local store — the marker
  /// list reads the asset node's bookmark children through the cache.
  final SyncV2Service? syncService;

  @override
  State<AssetBlockWidget> createState() => _AssetBlockWidgetState();
}

class _AssetBlockWidgetState extends State<AssetBlockWidget> {
  Asset? _asset;
  Uint8List? _imageBytes;
  String? _audioPath;
  String? _localFilePath;
  List<AudioBookmark> _bookmarks = const [];
  final Map<int, String> _bookmarkBlockIds = {};
  bool _loading = true;
  String? _error;

  late final AudioPlayerController _playerController = AudioPlayerController();

  @override
  void initState() {
    super.initState();
    _loadAsset();
  }

  Future<void> _loadAsset() async {
    try {
      // Local-first: blobs captured in local mode live in the on-device asset
      // store keyed by content hash; when a copy exists, render it from disk
      // instead of hitting the server URL.
      final store = LocalAssetStore();
      final local = await store.readMetadata(widget.uuid);
      final localFile =
          local == null ? null : await store.blobFile(local.assetHash);
      if (local != null && localFile != null) {
        _localFilePath = localFile.path;
        if (local.category == 'image') {
          _imageBytes = await localFile.readAsBytes();
        } else if (local.category == 'audio') {
          _audioPath = localFile.path;
          unawaited(_playerController.load(localFile.path));
          unawaited(_loadBookmarks());
        }
        if (!mounted) return;
        setState(() {
          _asset = Asset(
            assetId: widget.uuid,
            filename: local.originalName,
            mimeType: local.mimeType,
            sizeBytes: local.sizeBytes,
          );
          _loading = false;
        });
        return;
      }

      final repo = AssetRepository(dio: widget.dio);
      final info = await repo.fetchAssetInfo(widget.uuid);

      if (info.category == 'image') {
        // Sealed assets (info.iv) open through the custody cache; keyless
        // sessions surface the existing error text below, never ciphertext.
        _imageBytes = await repo.downloadBytes(widget.uuid, iv: info.iv);
      } else if (info.category == 'audio') {
        final tempDir = await getTemporaryDirectory();
        final name = info.filename;
        final ext = name.contains('.') ? name.split('.').last : 'm4a';
        final path = '${tempDir.path}/notees_asset_${widget.uuid}.$ext';
        final bytes = await repo.downloadBytes(widget.uuid, iv: info.iv);
        await File(path).writeAsBytes(bytes);
        _audioPath = path;
        unawaited(_playerController.load(path));
        unawaited(_loadBookmarks());
      }

      if (!mounted) return;
      setState(() {
        _asset = info;
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e.toString();
        _loading = false;
      });
    }
  }

  Future<void> _loadBookmarks() async {
    final sync = widget.syncService;
    if (sync == null) return;
    try {
      final content = await NodeRepository(
        dio: widget.dio,
        syncService: sync,
      ).fetchPageContent(widget.uuid);
      final bookmarks = content.node.children
          .map((child) => parseBookmarkText(nodeContentText(child.name)))
          .whereType<AudioBookmark>()
          .toList();
      if (!mounted || bookmarks.isEmpty) return;
      setState(() => _bookmarks = bookmarks);
    } catch (_) {
      // Markers are playback garnish — a failed read (offline start, a
      // half-synced cache) renders the player without them, never an error.
    }
  }

  /// The marker editor (the follow-up affordance): rename or delete the
  /// bookmark's block — plain content writes through the log, converging
  /// like any edit.
  Future<void> _editBookmark(AudioBookmark bookmark) async {
    final sync = widget.syncService;
    if (sync == null) return;
    final blockId = _bookmarkBlockIds[bookmark.seconds];
    if (blockId == null) return;
    final controller = TextEditingController(text: bookmark.label ?? '');
    final outcome = await showDialog<String>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: Text('Marker at ${formatBookmarkTime(bookmark.seconds)}'),
        content: TextField(
          controller: controller,
          decoration: const InputDecoration(labelText: 'Label'),
          autofocus: true,
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop('delete'),
            child: const Text('Delete'),
          ),
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(),
            child: const Text('Cancel'),
          ),
          FilledButton(
            onPressed: () => Navigator.of(dialogContext).pop('save'),
            child: const Text('Save'),
          ),
        ],
      ),
    );
    if (outcome == null || !mounted) return;
    try {
      if (outcome == 'delete') {
        await sync.emitLocal(
          opType: 'object.delete',
          payload: OperationPayloads.objectDelete(objectId: blockId),
          affectedNodeIds: [blockId],
        );
      } else {
        final label = controller.text.trim();
        await sync.emitLocal(
          opType: 'object.update',
          payload: OperationPayloads.objectUpdate(
            objectId: blockId,
            contentAst: [
              AstBuilder.text(bookmarkText(AudioBookmark(
                seconds: bookmark.seconds,
                label: label.isEmpty ? null : label,
              ))),
            ],
          ),
          affectedNodeIds: [blockId],
        );
      }
      unawaited(_loadBookmarks());
    } catch (_) {
      // Best-effort like the rest of the block chrome.
    }
  }

  Future<void> _openFile() async {
    final localPath = _localFilePath;
    final Uri uri;
    if (localPath != null) {
      uri = Uri.file(localPath);
    } else {
      final repo = AssetRepository(dio: widget.dio);
      final url = '${widget.dio.options.baseUrl}${repo.assetUrl(widget.uuid)}';
      uri = Uri.parse(url);
    }
    if (await canLaunchUrl(uri)) {
      await launchUrl(uri, mode: LaunchMode.externalApplication);
    }
  }

  @override
  void dispose() {
    _playerController.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;

    if (_loading) {
      return const Padding(
        padding: EdgeInsets.symmetric(vertical: 12),
        child: Center(
          child: SizedBox(
            width: 20,
            height: 20,
            child: CircularProgressIndicator(strokeWidth: 2),
          ),
        ),
      );
    }

    if (_error != null) {
      return Padding(
        padding: const EdgeInsets.symmetric(vertical: 8),
        child: Text(
          'Could not load asset: $_error',
          style: TextStyle(color: colors.error),
        ),
      );
    }

    final name = widget.filename ?? _asset?.filename ?? 'Asset';

    if (_imageBytes != null) {
      return Padding(
        padding: const EdgeInsets.symmetric(vertical: 8),
        child: ClipRRect(
          borderRadius: BorderRadius.circular(12),
          child: Image.memory(
            _imageBytes!,
            fit: BoxFit.cover,
            width: double.infinity,
          ),
        ),
      );
    }

    if (_audioPath != null) {
      // In-app playback (the AudioPlayerBar over the audioplayers seam) —
      // the system-player hand-off retired with it.
      return Padding(
        padding: const EdgeInsets.symmetric(vertical: 8),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              name,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: Theme.of(context).textTheme.bodyMedium,
            ),
            const SizedBox(height: 4),
            AudioPlayerBar(controller: _playerController, title: name),
            if (_bookmarks.isNotEmpty) ...[
              const SizedBox(height: 4),
              Wrap(
                spacing: 4,
                runSpacing: 4,
                children: [
                  for (final bookmark in _bookmarks)
                    GestureDetector(
                      onLongPress: () => _editBookmark(bookmark),
                      child: ActionChip(
                        label: Text(
                          bookmark.label != null
                              ? '${formatBookmarkTime(bookmark.seconds)} · ${bookmark.label}'
                              : formatBookmarkTime(bookmark.seconds),
                        ),
                        onPressed: () => _playerController.seek(
                          Duration(seconds: bookmark.seconds),
                        ),
                      ),
                    ),
                ],
              ),
            ],
          ],
        ),
      );
    }

    return ListTile(
      contentPadding: EdgeInsets.zero,
      leading: Icon(MdiIcons.fileDocument, color: colors.onSurfaceVariant),
      title: Text(
        name,
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
      ),
      trailing: IconButton(
        icon: Icon(MdiIcons.openInNew),
        tooltip: 'Open file',
        onPressed: _openFile,
      ),
    );
  }
}
