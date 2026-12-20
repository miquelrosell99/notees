import 'dart:io';
import 'package:file_selector/file_selector.dart';
import 'package:flutter/foundation.dart';
import 'package:go_router/go_router.dart';
import 'package:material_design_icons_flutter/material_design_icons_flutter.dart';
import 'package:material_ui/material_ui.dart';
import 'package:path/path.dart' as p;
import 'package:path_provider/path_provider.dart';
import 'package:provider/provider.dart';
import 'package:share_plus/share_plus.dart' as share_plus;
import 'package:shared_preferences/shared_preferences.dart';

import '../../../core/constants/system.dart';
import '../../../core/routing/router.dart';
import '../../../data/local/app_database.dart';
import '../../../data/repositories/asset_repository.dart';
import '../../../data/repositories/node_repository.dart';
import '../../../data/repositories/pending_asset_repository.dart';
import '../../../domain/services/local_asset_store.dart';
import '../../../domain/services/pending_asset_service.dart';
import '../../../domain/services/quick_capture.dart';
import '../../../shared/widgets/empty_state.dart';
import '../../../shared/widgets/fleet_card.dart';
import '../../../shared/widgets/skeletons.dart';
import '../../../shared/widgets/wide_constrained.dart';
import '../../auth/providers/auth_provider.dart';
import '../models/asset_hub_entry.dart';

typedef AssetEntriesLoader = Future<List<AssetHubEntry>> Function();
typedef AssetUploadHandler = Future<AssetUploadResult> Function(File file);
typedef AssetEntryHandler = Future<void> Function(AssetHubEntry entry);

class AssetsScreen extends StatefulWidget {
  @visibleForTesting
  static share_plus.SharePlus? debugShareClient;

  const AssetsScreen({
    super.key,
    this.loader,
    this.uploadHandler,
    this.shareHandler,
    this.openHandler,
    this.deleteHandler,
    this.restoreHandler,
  });

  final AssetEntriesLoader? loader;
  final AssetUploadHandler? uploadHandler;
  final AssetEntryHandler? shareHandler;
  final AssetEntryHandler? openHandler;
  final AssetEntryHandler? deleteHandler;
  final AssetEntryHandler? restoreHandler;

  @override
  State<AssetsScreen> createState() => _AssetsScreenState();
}

class _AssetsScreenState extends State<AssetsScreen> {
  final _searchController = TextEditingController();
  final _busy = <String>{};
  List<AssetHubEntry> _entries = const [];
  String _query = '';
  AssetTypeFilter _filter = AssetTypeFilter.all;
  AssetHubSort _sort = AssetHubSort.edited;
  bool _grid = true;
  bool _loading = true;
  bool _uploading = false;
  String? _error;
  String? _metadataWarning;
  int _pending = 0;
  int _failed = 0;

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    _searchController.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    if (mounted) setState(() => _loading = true);
    try {
      final prefs = await SharedPreferences.getInstance();
      final loader = widget.loader ?? _loadProductionEntries;
      final entries = await loader();
      final counts = widget.loader == null
          ? await PendingAssetRepository(AppDatabase()).counts()
          : (pending: 0, failed: 0);
      if (!mounted) return;
      setState(() {
        _entries = entries;
        _grid = prefs.getBool('assets.gallery.grid') ?? true;
        _pending = counts.pending;
        _failed = counts.failed;
        _error = null;
      });
    } catch (error) {
      if (mounted) setState(() => _error = error.toString());
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  Future<List<AssetHubEntry>> _loadProductionEntries() async {
    final auth = context.read<AuthProvider>();
    if (auth.dio == null) return const [];
    final repo = NodeRepository(dio: auth.dio!, syncService: auth.syncService);
    final store = LocalAssetStore();
    final results = await Future.wait([
      repo.fetchClassMembers(SystemClassUuids.asset),
      store.listMetadata(),
    ]);
    final nodes = results[0] as List<dynamic>;
    final local = <String, LocalAssetInfo>{
      for (final info in results[1] as List<LocalAssetInfo>) info.nodeId: info,
    };
    final remote = <String, Asset>{};
    if (auth.syncService?.serverless != true) {
      try {
        for (final asset in await AssetRepository(
          dio: auth.dio!,
        ).fetchAssets(limit: 500)) {
          remote[asset.assetId] = asset;
        }
        _metadataWarning = null;
      } catch (error) {
        _metadataWarning = 'Remote metadata is unavailable offline: $error';
      }
    }
    return [
      for (final node in nodes)
        AssetHubEntry(
          node: node,
          local: local[node.uuid],
          remote: remote[node.uuid],
        ),
    ];
  }

  List<AssetHubEntry> get _visible => filterAndSortAssets(
    _entries,
    query: _query,
    filter: _filter,
    sort: _sort,
  );

  Future<void> _setGrid(bool value) async {
    setState(() => _grid = value);
    final prefs = await SharedPreferences.getInstance();
    await prefs.setBool('assets.gallery.grid', value);
  }

  Future<void> _upload() async {
    if (_uploading) return;
    final files = await openFiles();
    if (files.isEmpty || !mounted) return;
    setState(() => _uploading = true);
    var uploaded = 0;
    var queued = 0;
    String? lastId;
    try {
      for (final file in files) {
        final handler = widget.uploadHandler ?? _uploadProductionFile;
        final result = await handler(File(file.path));
        if (result.outcome == AssetUploadOutcome.uploaded) {
          uploaded += 1;
          lastId = result.assetId;
        } else {
          queued += 1;
        }
      }
      await _load();
      if (!mounted) return;
      final message = [
        if (uploaded > 0) '$uploaded uploaded',
        if (queued > 0) '$queued queued for upload',
      ].join(' · ');
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(message)));
      if (uploaded == 1 && queued == 0 && lastId != null) {
        final entry = _entries.where((entry) => entry.id == lastId).firstOrNull;
        if (entry != null) await _open(entry);
      }
    } catch (error) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('Could not upload asset: $error')),
        );
      }
    } finally {
      if (mounted) setState(() => _uploading = false);
    }
  }

  Future<AssetUploadResult> _uploadProductionFile(File file) {
    final auth = context.read<AuthProvider>();
    return QuickCaptureService(
      dio: auth.dio!,
      syncService: auth.syncService,
    ).uploadStandaloneAsset(file);
  }

  Future<void> _open(AssetHubEntry entry) async {
    final handler = widget.openHandler;
    if (handler != null) {
      await handler(entry);
      return;
    }
    await context.push('${Routes.editor}/${entry.id}');
    if (mounted) await _load();
  }

  Future<void> _share(AssetHubEntry entry) async {
    if (_busy.contains(entry.id)) return;
    setState(() => _busy.add(entry.id));
    try {
      final handler = widget.shareHandler ?? _shareProductionFile;
      await handler(entry);
    } catch (error) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('Could not share ${entry.filename}: $error')),
        );
      }
    } finally {
      if (mounted) setState(() => _busy.remove(entry.id));
    }
  }

  Future<void> _shareProductionFile(AssetHubEntry entry) async {
    final auth = context.read<AuthProvider>();
    final store = LocalAssetStore();
    File? source;
    final local = entry.local;
    if (local != null) source = await store.blobFile(local.assetHash);
    final bytes = source != null
        ? await source.readAsBytes()
        : await AssetRepository(
            dio: auth.dio!,
          ).downloadBytes(entry.id, iv: entry.remote?.iv);
    final temp = await getTemporaryDirectory();
    final safeName = entry.filename.replaceAll(RegExp(r'[/\\]'), '_');
    final shareDir = await Directory(
      p.join(temp.path, 'asset-shares', entry.id),
    ).create(recursive: true);
    final file = await File(
      p.join(shareDir.path, safeName),
    ).writeAsBytes(bytes, flush: true);
    await (AssetsScreen.debugShareClient ?? share_plus.SharePlus.instance).share(
      share_plus.ShareParams(
        files: [share_plus.XFile(file.path, mimeType: entry.mimeType)],
        subject: entry.filename,
        fileNameOverrides: [entry.filename],
      ),
    );
  }

  Future<void> _delete(AssetHubEntry entry) async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: const Text('Move asset to Trash?'),
        content: Text('${entry.filename} can be restored from Trash.'),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: const Text('Cancel'),
          ),
          FilledButton(
            key: const ValueKey('confirm-delete-asset'),
            onPressed: () => Navigator.of(dialogContext).pop(true),
            child: const Text('Move to Trash'),
          ),
        ],
      ),
    );
    if (confirmed != true || !mounted) return;
    try {
      final handler = widget.deleteHandler ?? _deleteProductionNode;
      await handler(entry);
      await _load();
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text('${entry.filename} moved to Trash'),
          action: SnackBarAction(
            label: 'Undo',
            onPressed: () async {
              final restore = widget.restoreHandler ?? _restoreProductionNode;
              await restore(entry);
              if (mounted) await _load();
            },
          ),
        ),
      );
    } catch (error) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('Could not delete asset: $error')),
        );
      }
    }
  }

  Future<void> _deleteProductionNode(AssetHubEntry entry) {
    final auth = context.read<AuthProvider>();
    return NodeRepository(
      dio: auth.dio!,
      syncService: auth.syncService,
    ).deleteNode(entry.id);
  }

  Future<void> _restoreProductionNode(AssetHubEntry entry) {
    final auth = context.read<AuthProvider>();
    return NodeRepository(
      dio: auth.dio!,
      syncService: auth.syncService,
    ).restoreNode(entry.id);
  }

  @override
  Widget build(BuildContext context) {
    final visible = _visible;
    return Scaffold(
      appBar: AppBar(
        title: const Text('Assets'),
        actions: [
          IconButton(
            key: const ValueKey('asset-upload'),
            tooltip: 'New asset',
            onPressed: _uploading ? null : _upload,
            icon: _uploading
                ? const SizedBox(
                    width: 20,
                    height: 20,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  )
                : Icon(MdiIcons.fileUploadOutline),
          ),
          PopupMenuButton<AssetHubSort>(
            tooltip: 'Sort assets',
            initialValue: _sort,
            onSelected: (sort) => setState(() => _sort = sort),
            itemBuilder: (_) => const [
              PopupMenuItem(
                value: AssetHubSort.edited,
                child: Text('Recently edited'),
              ),
              PopupMenuItem(value: AssetHubSort.name, child: Text('Name')),
              PopupMenuItem(value: AssetHubSort.size, child: Text('File size')),
            ],
          ),
          IconButton(
            key: const ValueKey('asset-layout-toggle'),
            tooltip: _grid ? 'Show as list' : 'Show as gallery',
            onPressed: () => _setGrid(!_grid),
            icon: Icon(
              _grid ? MdiIcons.viewListOutline : MdiIcons.viewGridOutline,
            ),
          ),
        ],
      ),
      body: WideConstrained(
        maxWidth: 1400,
        child: RefreshIndicator(
          onRefresh: _load,
          child: _loading
              ? const CardListSkeleton(key: ValueKey('assets-loading'))
              : _error != null
              ? ListView(
                  children: [
                    EmptyState(
                      icon: MdiIcons.alertCircleOutline,
                      title: 'Could not load assets',
                      subtitle: _error,
                    ),
                    Center(
                      child: FilledButton.tonalIcon(
                        onPressed: _load,
                        icon: Icon(MdiIcons.refresh),
                        label: const Text('Retry'),
                      ),
                    ),
                  ],
                )
              : ListView(
                  padding: const EdgeInsets.fromLTRB(16, 8, 16, 32),
                  children: [
                    TextField(
                      key: const ValueKey('asset-search'),
                      controller: _searchController,
                      onChanged: (value) => setState(() => _query = value),
                      decoration: InputDecoration(
                        hintText: 'Search assets',
                        prefixIcon: Icon(MdiIcons.magnify),
                        suffixIcon: _query.isEmpty
                            ? null
                            : IconButton(
                                tooltip: 'Clear search',
                                onPressed: () {
                                  _searchController.clear();
                                  setState(() => _query = '');
                                },
                                icon: const Icon(Icons.close),
                              ),
                      ),
                    ),
                    const SizedBox(height: 12),
                    Wrap(
                      spacing: 8,
                      runSpacing: 8,
                      crossAxisAlignment: WrapCrossAlignment.center,
                      children: [
                        for (final filter in AssetTypeFilter.values)
                          FilterChip(
                            key: ValueKey('asset-filter-${filter.name}'),
                            selected: _filter == filter,
                            label: Text(switch (filter) {
                              AssetTypeFilter.all => 'All',
                              AssetTypeFilter.image => 'Images',
                              AssetTypeFilter.audio => 'Audio',
                              AssetTypeFilter.file => 'Files',
                            }),
                            onSelected: (_) => setState(() => _filter = filter),
                          ),
                        const SizedBox(width: 4),
                        Text(
                          '${visible.length} ${visible.length == 1 ? 'asset' : 'assets'}',
                          style: Theme.of(context).textTheme.labelMedium,
                        ),
                      ],
                    ),
                    if (_pending + _failed > 0) ...[
                      const SizedBox(height: 12),
                      Card(
                        elevation: 0,
                        child: ListTile(
                          leading: Icon(MdiIcons.cloudUploadOutline),
                          title: Text(
                            '$_pending waiting · $_failed failed uploads',
                          ),
                          subtitle: const Text(
                            'Manage the offline upload queue in Settings',
                          ),
                          trailing: Icon(MdiIcons.chevronRight),
                          onTap: () => context.push(Routes.settings),
                        ),
                      ),
                    ],
                    if (_metadataWarning != null) ...[
                      const SizedBox(height: 12),
                      Text(
                        _metadataWarning!,
                        style: Theme.of(context).textTheme.bodySmall?.copyWith(
                          color: Theme.of(context).colorScheme.onSurfaceVariant,
                        ),
                      ),
                    ],
                    const SizedBox(height: 16),
                    if (visible.isEmpty)
                      EmptyState(
                        icon: _entries.isEmpty
                            ? MdiIcons.fileMultipleOutline
                            : MdiIcons.fileSearchOutline,
                        title: _entries.isEmpty
                            ? 'No assets yet'
                            : 'No matching assets',
                        subtitle: _entries.isEmpty
                            ? 'Upload a file to make it reusable across your notes.'
                            : 'Try another search or type filter.',
                      )
                    else if (_grid)
                      GridView.builder(
                        key: const ValueKey('asset-gallery'),
                        shrinkWrap: true,
                        physics: const NeverScrollableScrollPhysics(),
                        itemCount: visible.length,
                        gridDelegate: SliverGridDelegateWithFixedCrossAxisCount(
                          crossAxisCount:
                              (MediaQuery.of(context).size.width / 230)
                                  .floor()
                                  .clamp(1, 5),
                          mainAxisSpacing: 12,
                          crossAxisSpacing: 12,
                          mainAxisExtent: 250,
                        ),
                        itemBuilder: (_, index) => _AssetCard(
                          entry: visible[index],
                          busy: _busy.contains(visible[index].id),
                          onOpen: () => _open(visible[index]),
                          onShare: () => _share(visible[index]),
                          onDelete: () => _delete(visible[index]),
                        ),
                      )
                    else
                      FleetCard(
                        key: const ValueKey('asset-list'),
                        child: Column(
                          children: [
                            for (
                              var index = 0;
                              index < visible.length;
                              index++
                            ) ...[
                              if (index > 0) const Divider(height: 1),
                              _AssetListTile(
                                entry: visible[index],
                                busy: _busy.contains(visible[index].id),
                                onOpen: () => _open(visible[index]),
                                onShare: () => _share(visible[index]),
                                onDelete: () => _delete(visible[index]),
                              ),
                            ],
                          ],
                        ),
                      ),
                  ],
                ),
        ),
      ),
    );
  }
}

class _AssetCard extends StatelessWidget {
  const _AssetCard({
    required this.entry,
    required this.busy,
    required this.onOpen,
    required this.onShare,
    required this.onDelete,
  });

  final AssetHubEntry entry;
  final bool busy;
  final VoidCallback onOpen;
  final VoidCallback onShare;
  final VoidCallback onDelete;

  @override
  Widget build(BuildContext context) {
    return FleetCard(
      key: ValueKey('asset-card-${entry.id}'),
      padding: EdgeInsets.zero,
      onTap: onOpen,
      onLongPress: onShare,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Expanded(child: AssetThumbnail(entry: entry)),
          Padding(
            padding: const EdgeInsets.fromLTRB(12, 10, 4, 10),
            child: Row(
              children: [
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        entry.filename,
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: Theme.of(context).textTheme.titleSmall,
                      ),
                      const SizedBox(height: 4),
                      Text(
                        '${entry.category} · ${formatAssetSize(entry.sizeBytes)}',
                        style: Theme.of(context).textTheme.labelSmall?.copyWith(
                          color: Theme.of(context).colorScheme.onSurfaceVariant,
                        ),
                      ),
                    ],
                  ),
                ),
                AssetActionsMenu(
                  entry: entry,
                  busy: busy,
                  onOpen: onOpen,
                  onShare: onShare,
                  onDelete: onDelete,
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

class _AssetListTile extends StatelessWidget {
  const _AssetListTile({
    required this.entry,
    required this.busy,
    required this.onOpen,
    required this.onShare,
    required this.onDelete,
  });

  final AssetHubEntry entry;
  final bool busy;
  final VoidCallback onOpen;
  final VoidCallback onShare;
  final VoidCallback onDelete;

  @override
  Widget build(BuildContext context) {
    return ListTile(
      key: ValueKey('asset-row-${entry.id}'),
      onTap: onOpen,
      leading: SizedBox(
        width: 56,
        height: 56,
        child: AssetThumbnail(entry: entry),
      ),
      title: Text(entry.filename, maxLines: 1, overflow: TextOverflow.ellipsis),
      subtitle: Text('${entry.mimeType} · ${formatAssetSize(entry.sizeBytes)}'),
      trailing: AssetActionsMenu(
        entry: entry,
        busy: busy,
        onOpen: onOpen,
        onShare: onShare,
        onDelete: onDelete,
      ),
    );
  }
}

class AssetActionsMenu extends StatelessWidget {
  const AssetActionsMenu({
    super.key,
    required this.entry,
    required this.busy,
    required this.onOpen,
    required this.onShare,
    required this.onDelete,
  });

  final AssetHubEntry entry;
  final bool busy;
  final VoidCallback onOpen;
  final VoidCallback onShare;
  final VoidCallback onDelete;

  @override
  Widget build(BuildContext context) {
    return PopupMenuButton<String>(
      tooltip: 'Actions for ${entry.filename}',
      enabled: !busy,
      icon: busy
          ? const SizedBox(
              width: 18,
              height: 18,
              child: CircularProgressIndicator(strokeWidth: 2),
            )
          : Icon(MdiIcons.dotsVertical),
      onSelected: (action) {
        if (action == 'open') onOpen();
        if (action == 'share') onShare();
        if (action == 'delete') onDelete();
      },
      itemBuilder: (_) => [
        const PopupMenuItem(value: 'open', child: Text('Open')),
        PopupMenuItem(
          value: 'share',
          child: Text(entry.category == 'image' ? 'Share image' : 'Share file'),
        ),
        const PopupMenuItem(value: 'delete', child: Text('Move to Trash')),
      ],
    );
  }
}

class AssetThumbnail extends StatefulWidget {
  const AssetThumbnail({super.key, required this.entry});

  final AssetHubEntry entry;

  @override
  State<AssetThumbnail> createState() => _AssetThumbnailState();
}

class _AssetThumbnailState extends State<AssetThumbnail> {
  Uint8List? _bytes;
  bool _failed = false;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    if (widget.entry.category != 'image') return;
    try {
      final local = widget.entry.local;
      if (local != null) {
        final file = await LocalAssetStore().blobFile(local.assetHash);
        if (file != null) {
          _bytes = await file.readAsBytes();
        }
      } else {
        final auth = context.read<AuthProvider>();
        _bytes = await AssetRepository(
          dio: auth.dio!,
        ).downloadBytes(widget.entry.id, iv: widget.entry.remote?.iv);
      }
    } catch (_) {
      _failed = true;
    }
    if (mounted) setState(() {});
  }

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final bytes = _bytes;
    final child = bytes == null
        ? Center(
            child: Icon(
              switch (widget.entry.category) {
                'image' =>
                  _failed ? MdiIcons.imageBrokenVariant : MdiIcons.imageOutline,
                'audio' => MdiIcons.musicNoteOutline,
                _ => MdiIcons.fileDocumentOutline,
              },
              size: 42,
              color: colors.onSurfaceVariant,
            ),
          )
        : Image.memory(
            bytes,
            fit: BoxFit.cover,
            width: double.infinity,
            height: double.infinity,
            semanticLabel: widget.entry.filename,
            errorBuilder: (_, _, _) => Center(
              child: Icon(
                MdiIcons.imageBrokenVariant,
                color: colors.onSurfaceVariant,
              ),
            ),
          );
    return ClipRRect(
      borderRadius: const BorderRadius.vertical(top: Radius.circular(20)),
      child: ColoredBox(color: colors.surfaceContainerHighest, child: child),
    );
  }
}
