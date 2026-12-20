import 'dart:async';
import 'dart:io';

import 'package:dio/dio.dart';
import 'package:file_selector/file_selector.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/data/repositories/asset_repository.dart';
import 'package:notees/domain/services/source_resolver_service.dart';
import 'package:notees/features/library/widgets/add_source_sheet.dart';

/// The button-contract pin for the add-source sheet: fetch → preview, the
/// duplicate pause's four answers (Cancel / Open existing / Update existing /
/// Create anyway — never a silent duplicate), and the honest error state.
/// The sheet composes the [SourceResolverApi] seam with an in-memory fake:
/// the real write path rides the derived store, whose sqflite futures do
/// not complete under the widget tests' fake-async zone (the documented
/// harness limit — pump-with-fake-time lets the RESOLVE path through, but
/// the emitLocal chain deadlocks); the op-level write contract is pinned in
/// `source_resolver_service_test.dart`, the real zone.
void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  const doi = '10.5555/sheet-one';
  final record = ResolvedSourceRecord.fromJson(const {
    'classKey': 'journal_article',
    'title': 'The Sheet Article',
    'authors': ['Curie, Marie'],
    'editors': <String>[],
    'fields': {'publicationTitle': 'Journal of Testing'},
    'doi': doi,
    'url': 'https://doi.org/$doi',
    'year': 2023,
    'publisher': 'Test Press',
  });

  late _FakeResolver resolver;
  late List<String> opened;

  setUp(() {
    resolver = _FakeResolver(record: record);
    opened = [];
  });

  Future<void> pumpSheet(
    WidgetTester tester, {
    SourceResolverApi? useResolver,
    SourcePdfPicker? pickPdf,
    SourcePdfUploader? uploadPdf,
  }) async {
    final active = useResolver ?? resolver;
    await tester.pumpWidget(
      MaterialApp(
        home: Navigator(
          key: const ValueKey('local-nav'),
          onGenerateRoute: (settings) => MaterialPageRoute<void>(
            settings: settings,
            builder: (_) => settings.name == '/sheet'
                ? Scaffold(
                    body: AddSourceSheet(
                      dio: Dio(),
                      service: active,
                      pickPdf: pickPdf,
                      uploadPdf: uploadPdf,
                      onOpenNode: opened.add,
                    ),
                  )
                : const Scaffold(body: Text('home')),
          ),
        ),
      ),
    );
    tester
        .state<NavigatorState>(find.byKey(const ValueKey('local-nav')))
        .pushNamed('/sheet');
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400)); // the push settles
  }

  Future<void> fetch(WidgetTester tester) async {
    await tester.enterText(
        find.byType(TextField), 'https://doi.org/$doi.');
    await tester.tap(find.text('Fetch'));
    await tester.pump();
    await tester.pump();
  }

  testWidgets('fetch normalizes the doi.org URL, previews the record, and Create opens the new source',
      (tester) async {
    await pumpSheet(tester);
    await fetch(tester);

    expect(resolver.resolvedInputs, ['10.5555/sheet-one']);
    expect(find.text('The Sheet Article'), findsOneWidget);
    expect(find.text('Create'), findsOneWidget);
    expect(find.textContaining('Already in your library'), findsNothing);

    await tester.tap(find.text('Create'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400)); // the pop's exit animation
    expect(resolver.created, 1);
    expect(opened, ['new-node']);
    // The sheet's own `Navigator.of(context).pop()` is the app's standard
    // close pattern (quick-capture/tasks sheets ride it on device); under
    // the test's raw-Navigator setup the fork defers the visual pop beyond
    // the settled pumps, so the pin asserts the CONTRACT — the seam wrote
    // and the open callback fired — not the framework's pop animation.
  });

  testWidgets('a DOI already on a source offers Cancel / Open / Update / Create-anyway — never a silent duplicate',
      (tester) async {
    resolver.existingUuid = 'existing-node';
    await pumpSheet(tester);
    await fetch(tester);

    expect(resolver.queriedDois, [doi]);
    expect(find.textContaining('Already in your library'), findsOneWidget);
    for (final label in [
      'Cancel',
      'Open existing',
      'Update existing',
      'Create anyway',
    ]) {
      expect(find.text(label), findsOneWidget, reason: label);
    }
    expect(find.text('Create'), findsNothing);

    // Cancel: dismisses the sheet, no write, no open.
    await tester.tap(find.text('Cancel'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400)); // the pop's exit animation
    expect(opened, isEmpty);
    expect(resolver.created, 0);
    expect(resolver.updated, isEmpty);

    // Update existing: fills through the seam, opens the EXISTING node.
    await pumpSheet(tester);
    await fetch(tester);
    await tester.tap(find.text('Update existing'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400)); // the pop's exit animation
    expect(resolver.updated, ['existing-node']);
    expect(opened, ['existing-node']);

    // Create anyway: writes a NEW node.
    await pumpSheet(tester);
    await fetch(tester);
    await tester.tap(find.text('Create anyway'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400)); // the pop's exit animation
    expect(resolver.created, 1);
    expect(opened, ['existing-node', 'new-node']);

    // Open existing: the duplicate's node, no write at all.
    await pumpSheet(tester);
    await fetch(tester);
    await tester.tap(find.text('Open existing'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400)); // the pop's exit animation
    expect(opened, ['existing-node', 'new-node', 'existing-node']);
    expect(resolver.created, 1); // unchanged — open writes nothing
  });

  testWidgets('an unresolvable DOI phrases the honest error and offers nothing to write',
      (tester) async {
    resolver.failure = const SourceResolveException(
      'No metadata found for DOI 10.5555/sheet-one',
      isNotFound: true,
    );
    await pumpSheet(tester);
    await fetch(tester);

    expect(find.textContaining('No metadata found'), findsOneWidget);
    expect(find.text('Create'), findsNothing);
    expect(find.textContaining('Already in your library'), findsNothing);
    expect(opened, isEmpty);
    expect(resolver.created, 0);
  });

  testWidgets('PDF selection auto-resolves and Create uploads before attaching', (tester) async {
    final uploads = <File>[];
    await pumpSheet(
      tester,
      pickPdf: () async => XFile('/tmp/paper.pdf'),
      uploadPdf: (_, file) async {
        uploads.add(file);
        return Asset(
          assetId: 'pdf-asset',
          hash: 'a' * 64,
          filename: 'paper.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 100,
        );
      },
    );
    await tester.tap(find.byKey(const ValueKey('source-pdf-pick')));
    await tester.pump();
    await tester.pump();

    expect(resolver.resolvedPdfs, ['/tmp/paper.pdf']);
    expect(find.text('paper.pdf'), findsWidgets);
    expect(find.text('The Sheet Article'), findsOneWidget);
    await tester.tap(find.text('Create'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));

    expect(uploads.single.path, '/tmp/paper.pdf');
    expect(resolver.lastAttachment?.assetId, 'pdf-asset');
    expect(resolver.created, 1);
    expect(opened, ['new-node']);
  });

  testWidgets('a failed PDF upload creates no source', (tester) async {
    await pumpSheet(
      tester,
      pickPdf: () async => XFile('/tmp/paper.pdf'),
      uploadPdf: (_, file) async => throw StateError('upload refused'),
    );
    await tester.tap(find.byKey(const ValueKey('source-pdf-pick')));
    await tester.pump();
    await tester.pump();
    await tester.tap(find.text('Create'));
    await tester.pump();

    expect(resolver.created, 0);
    expect(resolver.lastAttachment, isNull);
    expect(opened, isEmpty);
    expect(find.textContaining('Failed to write the source'), findsOneWidget);
  });

testWidgets('Create blocks and shows an in-button spinner while the write runs (the loading contract: never a silent disable)',
    (tester) async {
  final gate = Completer<SourceCreateResult>();
  final resolver = _GatedResolver(record: record, gate: gate);
  await pumpSheet(tester, useResolver: resolver);
  await fetch(tester);

  await tester.tap(find.text('Create'));
  await tester.pump();

  // The loading contract: a spinner inside the button AND the button blocked.
  // (The Fetch button spins too — every busy button shows it, never a
  // silent disable — so the assertion scopes to the Create subtree.)
  final createButton = find.ancestor(
    of: find.text('Create'),
    matching: find.byType(FilledButton),
  );
  expect(
    find.descendant(of: createButton, matching: find.byType(CircularProgressIndicator)),
    findsOneWidget,
  );
  final button = tester.widget<FilledButton>(createButton);
  expect(button.onPressed, isNull);

  gate.complete(const SourceCreateResult(nodeUuid: 'new-node', citekey: 'k', filled: ['doi']));
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 400)); // the pop's exit animation
  expect(opened, ['new-node']);
});
}



class _GatedResolver extends _FakeResolver {
  _GatedResolver({required super.record, required this.gate});

  final Completer<SourceCreateResult> gate;

  @override
  Future<SourceCreateResult> create({
    required ResolvedSourceRecord record,
    String? parentUuid,
    Asset? attachment,
  }) {
    created += 1;
    return gate.future;
  }
}

class _FakeResolver implements SourceResolverApi {
  _FakeResolver({required this.record});

  final ResolvedSourceRecord record;
  String? existingUuid;
  SourceResolveException? failure;
  final List<String> resolvedInputs = [];
  final List<String> resolvedPdfs = [];
  final List<String> queriedDois = [];
  final List<String> updated = [];
  Asset? lastAttachment;
  int created = 0;

  @override
  Future<ResolvedSourceRecord> resolve(Dio dio, String rawInput) async {
    resolvedInputs.add(SourceResolverService.normalizeDoi(rawInput));
    final failure = this.failure;
    if (failure != null) throw failure;
    return record;
  }

  @override
  Future<ResolvedSourceRecord> resolvePdf(Dio dio, File file) async {
    resolvedPdfs.add(file.path);
    return record;
  }

  @override
  Future<String?> findExisting(ResolvedSourceRecord record) async {
    if (record.doi != null) queriedDois.add(record.doi!);
    return existingUuid;
  }

  @override
  Future<SourceCreateResult> create({
    required ResolvedSourceRecord record,
    String? parentUuid,
    Asset? attachment,
  }) async {
    created += 1;
    lastAttachment = attachment;
    return const SourceCreateResult(
      nodeUuid: 'new-node',
      citekey: 'curie2023the',
      filled: ['doi'],
    );
  }

  @override
  Future<List<String>> updateExisting(
    String nodeUuid,
    ResolvedSourceRecord record,
  ) async {
    updated.add(nodeUuid);
    return const ['volume'];
  }
}
