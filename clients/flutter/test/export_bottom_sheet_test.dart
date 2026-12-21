import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/repositories/node_cache_repository.dart';
import 'package:notees/domain/services/export_document.dart';
import 'package:notees/domain/services/export_service.dart';
import 'package:notees/features/editor/widgets/export_bottom_sheet.dart';

class _FakeExportService extends ExportService {
  _FakeExportService() : super(NodeCacheRepository(AppDatabase()));

  ExportOptions? lastOptions;
  bool? lastIncludeChildPages;

  @override
  Future<ExportedDocument> exportMarkdown(
    String rootId, {
    ExportOptions options = const ExportOptions(),
    bool includeChildPages = true,
  }) async {
    lastOptions = options;
    lastIncludeChildPages = includeChildPages;
    return const ExportedDocument(
      text: '# Markdown preview',
      filename: 'page.md',
      mimeType: 'text/markdown',
    );
  }

  @override
  Future<ExportedDocument> exportHtml(
    String rootId, {
    ExportOptions options = const ExportOptions(),
    bool includeChildPages = true,
  }) async {
    lastOptions = options;
    lastIncludeChildPages = includeChildPages;
    return const ExportedDocument(
      text: '<h1>HTML preview</h1>',
      filename: 'page.html',
      mimeType: 'text/html',
    );
  }
}

void main() {
  testWidgets('format options drive preview and native file sharing', (
    tester,
  ) async {
    final service = _FakeExportService();
    ExportedDocument? shared;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: ExportBottomSheet(
            nodeUuid: 'node-1',
            nodeName: 'Research',
            service: service,
            onShare: (document) async => shared = document,
          ),
        ),
      ),
    );
    await tester.pump(const Duration(milliseconds: 400));
    expect(find.text('# Markdown preview'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('export-format')));
    await tester.pumpAndSettle();
    await tester.tap(find.text('HTML').last);
    await tester.pump(const Duration(milliseconds: 400));
    expect(find.text('<h1>HTML preview</h1>'), findsOneWidget);
    await tester.tap(find.text('Include child pages'));
    await tester.pump(const Duration(milliseconds: 400));
    expect(service.lastIncludeChildPages, isFalse);
    await tester.tap(find.text('Show classes'));
    await tester.pump(const Duration(milliseconds: 400));
    expect(service.lastOptions?.showTypeLabels, isTrue);
    await tester.ensureVisible(find.byKey(const ValueKey('export-share')));
    await tester.tap(find.byKey(const ValueKey('export-share')));
    await tester.pumpAndSettle();
    expect(shared?.filename, 'page.html');
    expect(shared?.mimeType, 'text/html');
    expect(shared?.text, '<h1>HTML preview</h1>');
  });
}
