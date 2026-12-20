import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/core/constants/system.dart';
import 'package:notees/data/models/node.dart';
import 'package:notees/data/repositories/asset_repository.dart';
import 'package:notees/domain/services/local_asset_store.dart';
import 'package:notees/domain/services/pending_asset_service.dart';
import 'package:notees/domain/services/quick_capture.dart';
import 'package:notees/features/assets/models/asset_hub_entry.dart';
import 'package:notees/features/assets/screens/assets_screen.dart';
import 'package:shared_preferences/shared_preferences.dart';

AssetHubEntry _entry(
  String id,
  String name,
  String mime,
  int size, {
  String edited = '2026-12-20T12:00:00Z',
}) {
  final node = Node(
    id: 0,
    uuid: id,
    name: name,
    displayName: name,
    classesUuid: const [SystemClassUuids.asset],
    writeDate: edited,
  );
  if (mime.startsWith('image/')) {
    return AssetHubEntry(
      node: node,
      local: LocalAssetInfo(
        nodeId: id,
        assetHash: 'missing-$id',
        mimeType: mime,
        sizeBytes: size,
        originalName: name,
      ),
    );
  }
  return AssetHubEntry(
    node: node,
    remote: Asset(assetId: id, filename: name, mimeType: mime, sizeBytes: size),
  );
}

List<AssetHubEntry> get _entries => [
  _entry('image', 'cover.png', 'image/png', 2048),
  _entry(
    'audio',
    'voice.m4a',
    'audio/mp4',
    4096,
    edited: '2026-12-20T13:00:00Z',
  ),
  _entry(
    'document',
    'paper.pdf',
    'application/pdf',
    8192,
    edited: '2026-12-20T11:00:00Z',
  ),
];

Future<void> _pumpAssets(
  WidgetTester tester, {
  List<AssetHubEntry>? entries,
  AssetUploadHandler? uploadHandler,
  AssetEntryHandler? shareHandler,
  AssetEntryHandler? openHandler,
  AssetEntryHandler? deleteHandler,
  AssetEntryHandler? restoreHandler,
}) async {
  SharedPreferences.setMockInitialValues({});
  await tester.pumpWidget(
    MaterialApp(
      home: AssetsScreen(
        loader: () async => entries ?? _entries,
        uploadHandler: uploadHandler,
        shareHandler: shareHandler,
        openHandler: openHandler ?? (_) async {},
        deleteHandler: deleteHandler,
        restoreHandler: restoreHandler,
      ),
    ),
  );
  await tester.pumpAndSettle();
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('asset filtering and sorting follow metadata with stable ties', () {
    expect(
      filterAndSortAssets(
        _entries,
        query: '',
        filter: AssetTypeFilter.all,
        sort: AssetHubSort.edited,
      ).map((entry) => entry.id),
      ['audio', 'image', 'document'],
    );
    expect(
      filterAndSortAssets(
        _entries,
        query: 'pdf',
        filter: AssetTypeFilter.file,
        sort: AssetHubSort.name,
      ).map((entry) => entry.id),
      ['document'],
    );
    expect(
      filterAndSortAssets(
        _entries,
        query: '',
        filter: AssetTypeFilter.all,
        sort: AssetHubSort.size,
      ).map((entry) => entry.id),
      ['document', 'audio', 'image'],
    );
    expect(formatAssetSize(512), '512 B');
    expect(formatAssetSize(2048), '2.0 KB');
    expect(formatAssetSize(5 * 1024 * 1024), '5.0 MB');
  });

  testWidgets('search, type filters, and list preference reshape the gallery', (
    tester,
  ) async {
    await _pumpAssets(tester);
    expect(find.byKey(const ValueKey('asset-gallery')), findsOneWidget);
    expect(find.text('cover.png'), findsOneWidget);
    expect(find.text('voice.m4a'), findsOneWidget);
    expect(find.text('paper.pdf'), findsOneWidget);

    await tester.enterText(find.byKey(const ValueKey('asset-search')), 'voice');
    await tester.pumpAndSettle();
    expect(find.text('voice.m4a'), findsOneWidget);
    expect(find.text('cover.png'), findsNothing);
    expect(find.text('1 asset'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('asset-filter-image')));
    await tester.pumpAndSettle();
    expect(find.text('No matching assets'), findsOneWidget);
    await tester.tap(find.byTooltip('Clear search'));
    await tester.pumpAndSettle();
    expect(find.text('cover.png'), findsOneWidget);
    expect(find.text('voice.m4a'), findsNothing);

    await tester.tap(find.byKey(const ValueKey('asset-layout-toggle')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('asset-list')), findsOneWidget);
    expect(
      (await SharedPreferences.getInstance()).getBool('assets.gallery.grid'),
      isFalse,
    );
  });

  testWidgets('asset actions open and share the selected file', (tester) async {
    final opened = <String>[];
    final shared = <String>[];
    await _pumpAssets(
      tester,
      openHandler: (entry) async => opened.add(entry.id),
      shareHandler: (entry) async => shared.add(entry.id),
    );

    await tester.tap(find.byTooltip('Actions for cover.png'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Open'));
    await tester.pumpAndSettle();
    expect(opened, ['image']);

    await tester.tap(find.byTooltip('Actions for cover.png'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Share image'));
    await tester.pumpAndSettle();
    expect(shared, ['image']);
  });

  testWidgets('trash confirmation and undo call the same node lifecycle', (
    tester,
  ) async {
    final deleted = <String>[];
    final restored = <String>[];
    await _pumpAssets(
      tester,
      deleteHandler: (entry) async => deleted.add(entry.id),
      restoreHandler: (entry) async => restored.add(entry.id),
    );

    await tester.tap(find.byTooltip('Actions for cover.png'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Move to Trash'));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('confirm-delete-asset')));
    await tester.pumpAndSettle();
    expect(deleted, ['image']);
    await tester.tap(find.text('Undo'));
    await tester.pumpAndSettle();
    expect(restored, ['image']);
  });

  testWidgets('multi-file upload reports uploaded and queued outcomes', (
    tester,
  ) async {
    const channel = MethodChannel('plugins.flutter.io/file_selector');
    final messenger =
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
    messenger.setMockMethodCallHandler(channel, (call) async {
      expect(call.method, 'openFile');
      expect(call.arguments['multiple'], isTrue);
      return ['/tmp/capture.png', '/tmp/report.pdf'];
    });
    addTearDown(() => messenger.setMockMethodCallHandler(channel, null));
    final uploads = <String>[];
    await _pumpAssets(
      tester,
      uploadHandler: (file) async {
        uploads.add(file.path);
        return uploads.length == 1
            ? const AssetUploadResult(
                AssetUploadOutcome.uploaded,
                assetId: 'new-asset',
              )
            : const AssetUploadResult(AssetUploadOutcome.queued);
      },
    );

    await tester.tap(find.byKey(const ValueKey('asset-upload')));
    await tester.pumpAndSettle();
    expect(uploads, ['/tmp/capture.png', '/tmp/report.pdf']);
    expect(find.text('1 uploaded · 1 queued for upload'), findsOneWidget);
  });
}
