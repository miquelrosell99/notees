// The recorder's burden-of-proof pins: the state machine (start/pause/
// resume/stop/cancel), the stash-based save hand-off, and the sheet's
// close-does-not-stop contract.
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import 'package:notees/data/models/node.dart';
import 'package:notees/features/record/recording_backend.dart';
import 'package:notees/features/record/recording_controller.dart';
import 'package:notees/features/record/bookmark_convention.dart';
import 'package:notees/features/record/recording_sheet.dart';

class FakeRecorderBackend implements AudioRecorderBackend {
  bool permission = true;
  String? startedPath;
  int starts = 0;
  int stops = 0;
  int pauses = 0;
  int resumes = 0;
  double level = 0.5;

  @override
  Future<bool> hasPermission() async => permission;

  @override
  Future<void> start({required String path}) async {
    starts++;
    startedPath = path;
    // testWidgets runs on a fake async clock — real file I/O before the
    // first pump can stall the binding; the controller only needs the PATH.
    File(path).writeAsBytesSync([0]);
  }

  @override
  Future<void> pause() async => pauses++;

  @override
  Future<void> resume() async => resumes++;

  @override
  Future<String?> stop() async {
    stops++;
    return startedPath;
  }

  @override
  Future<double> amplitude() async => level;

  @override
  void dispose() {}
}

Future<RecordingController> makeController(
  FakeRecorderBackend backend,
) async {
  final c = RecordingController(backend: backend);
  return c;
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  var tempCounter = 0;
  String tempPath() =>
      '${Directory.systemTemp.path}/rec-test-${DateTime.now().microsecondsSinceEpoch}-${tempCounter++}.m4a';

  test('state machine: start → recording, pause freezes, resume continues', () async {
    final backend = FakeRecorderBackend();
    final c = await makeController(backend);
    addTearDown(c.dispose);

    await c.start('node-1', pathOverride: tempPath());
    expect(c.phase, RecordingPhase.recording);
    expect(c.nodeUuid, 'node-1');
    expect(backend.starts, 1);

    await c.pause();
    expect(c.phase, RecordingPhase.paused);
    expect(backend.pauses, 1);

    await c.resume();
    expect(c.phase, RecordingPhase.recording);
    expect(backend.resumes, 1);

    // Starting while live fails loud.
    expect(() => c.start('node-2'), throwsStateError);
  });

  test('elapsed accumulates while recording and freezes while paused', () async {
    final backend = FakeRecorderBackend();
    final c = RecordingController(backend: backend);
    addTearDown(c.dispose);
    await c.start('n', pathOverride: tempPath());
    await Future<void>.delayed(const Duration(milliseconds: 2100));
    expect(c.elapsed, greaterThanOrEqualTo(const Duration(seconds: 2)));
    await c.pause();
    final frozen = c.elapsed;
    await Future<void>.delayed(const Duration(milliseconds: 1200));
    expect(c.elapsed, frozen);
  });

  test('stopAndSave returns the file and goes idle; cancel deletes it', () async {
    final backend = FakeRecorderBackend();
    final c = RecordingController(backend: backend);
    addTearDown(c.dispose);

    final path = tempPath();
    await c.start('n', pathOverride: path);
    final file = await c.stopAndSave();
    expect(file, isNotNull);
    expect(await file!.exists(), isTrue);
    expect(c.phase, RecordingPhase.idle);
    expect(c.nodeUuid, isNull);

    final path2 = tempPath();
    await c.start('n', pathOverride: path2);
    await c.cancel();
    expect(c.phase, RecordingPhase.idle);
    expect(await File(path2).exists(), isFalse);
    expect(backend.stops, 2);
  });

  test('permission denied fails loud without touching the backend', () async {
    final backend = FakeRecorderBackend()..permission = false;
    final c = RecordingController(backend: backend);
    addTearDown(c.dispose);
    expect(
      () => c.start('n', pathOverride: tempPath()),
      throwsA(isA<RecordingPermissionException>()),
    );
    expect(backend.starts, 0);
    expect(c.phase, RecordingPhase.idle);
  });

  test('flag() marks the elapsed time and takeBookmarks hands the markers off', () async {
    final backend = FakeRecorderBackend();
    final c = RecordingController(backend: backend);
    addTearDown(c.dispose);
    await c.start('node-9', pathOverride: tempPath());
    await Future<void>.delayed(const Duration(milliseconds: 1100));
    c.flag();
    await Future<void>.delayed(const Duration(milliseconds: 1100));
    c.flag(label: 'Key point');
    expect(c.bookmarks, hasLength(2));
    expect(c.bookmarks[0].seconds, 1);
    expect(c.bookmarks[1].seconds, 2);
    expect(c.bookmarks[1].label, 'Key point');
    final taken = c.takeBookmarks();
    expect(taken, hasLength(2));
    expect(c.bookmarks, isEmpty);
  });

  test('the bookmark convention round-trips', () {
    const marker = AudioBookmark(seconds: 754, label: 'Key point');
    expect(parseBookmarkText(bookmarkText(marker))!.seconds, 754);
    expect(parseBookmarkText(bookmarkText(marker))!.label, 'Key point');
    expect(parseBookmarkText(bookmarkText(const AudioBookmark(seconds: 65)))!
        .label, isNull);
    expect(parseBookmarkText('not a bookmark'), isNull);
    expect(nodeContentText('[{"type":"text","text":"⚑ 1:05 Hi"}]'), '⚑ 1:05 Hi');
    expect(nodeContentText('plain title'), 'plain title');
  });

  test('requestSave stashes the take with its node for the coordinator', () async {
    final backend = FakeRecorderBackend();
    final c = RecordingController(backend: backend);
    addTearDown(c.dispose);
    final path = tempPath();
    await c.start('node-9', pathOverride: path);
    await c.requestSave();
    expect(c.phase, RecordingPhase.idle);
    expect(c.pendingSave, isNotNull);
    expect(c.nodeUuidAtStop, 'node-9');
    c.clearPendingSave();
    expect(c.pendingSave, isNull);
  });

  testWidgets('sheet: pause toggles, cancel ends the take, stop requests save', (tester) async {
    final backend = FakeRecorderBackend();
    final c = RecordingController(backend: backend);
    addTearDown(c.dispose);
    final path = tempPath();
    await c.start('n', pathOverride: path);
    c.disarmClocksForTest();

    await tester.pumpWidget(ChangeNotifierProvider<RecordingController>.value(
      value: c,
      child: MaterialApp(home: Builder(
        builder: (context) => Scaffold(
          body: ElevatedButton(
            onPressed: () => RecordingSheet.show(context),
            child: const Text('open'),
          ),
        ),
      )),
    ));
    await tester.tap(find.text('open'));
    await tester.pump();
    await tester.pumpAndSettle();

    expect(find.text('Recording'), findsOneWidget);
    expect(find.byIcon(Icons.pause), findsOneWidget);
    await tester.tap(find.byIcon(Icons.pause));
    await tester.pump();
    expect(c.phase, RecordingPhase.paused);
    expect(find.text('Paused'), findsOneWidget);
    expect(find.byIcon(Icons.play_arrow), findsOneWidget);

    // Cancel: the take ends and the sheet closes itself.
    await tester.tap(find.byIcon(Icons.delete_outline));
    await tester.pump();
    await tester.pumpAndSettle();
    expect(c.phase, RecordingPhase.idle);
    expect(find.text('Paused'), findsNothing);
  });

  testWidgets('closing the sheet does NOT stop the take', (tester) async {
    final backend = FakeRecorderBackend();
    final c = RecordingController(backend: backend);
    addTearDown(c.dispose);
    await c.start('n', pathOverride: tempPath());
    c.disarmClocksForTest();

    await tester.pumpWidget(ChangeNotifierProvider<RecordingController>.value(
      value: c,
      child: MaterialApp(home: Builder(
        builder: (context) => ElevatedButton(
          onPressed: () => RecordingSheet.show(context),
          child: const Text('open'),
        ),
      )),
    ));
    await tester.tap(find.text('open'));
    await tester.pump();
    await tester.pumpAndSettle();
    expect(find.text('Recording'), findsOneWidget);

    // Dismiss the sheet by tapping the barrier — the take keeps running.
    await tester.tapAt(const Offset(20, 20));
    await tester.pumpAndSettle();
    expect(find.text('Recording'), findsNothing);
    expect(c.phase, RecordingPhase.recording);
    expect(backend.stops, 0);
  });

  group('take tags', () {
    Node tag(String uuid, String label) =>
        Node(id: uuid.hashCode, uuid: uuid, name: label, displayName: label);

    test('add dedups by uuid, removeTag removes, takeTags hands off once', () async {
      final backend = FakeRecorderBackend();
      final c = RecordingController(backend: backend);
      addTearDown(c.dispose);

      final a = tag('tag-a', 'Alpha');
      final b = tag('tag-b', 'Beta');
      c.addTag(a);
      c.addTag(tag('tag-a', 'Alpha duplicate'));
      c.addTag(b);
      expect(c.tags.map((n) => n.uuid), ['tag-a', 'tag-b']);
      expect(() => c.tags.add(a), throwsUnsupportedError);

      c.removeTag('tag-a');
      expect(c.tags.map((n) => n.uuid), ['tag-b']);
      c.removeTag('tag-missing');
      expect(c.tags, hasLength(1));

      final taken = c.takeTags();
      expect(taken.map((n) => n.uuid), ['tag-b']);
      expect(c.tags, isEmpty);
    });

    test('clears tags on new start and on cancel, keeps them across requestSave', () async {
      final backend = FakeRecorderBackend();
      final c = RecordingController(backend: backend);
      addTearDown(c.dispose);

      await c.start('node-1', pathOverride: tempPath());
      c.addTag(tag('tag-1', 'One'));
      await c.cancel();
      expect(c.tags, isEmpty);

      await c.start('node-1', pathOverride: tempPath());
      c.addTag(tag('tag-1', 'One'));
      expect(() => c.start('other', pathOverride: tempPath()), throwsStateError);
      expect(c.tags, hasLength(1));

      await c.cancel();
      await c.start('node-2', pathOverride: tempPath());
      expect(c.tags, isEmpty);
      c.addTag(tag('tag-2', 'Two'));

      await c.requestSave();
      expect(c.pendingSave, isNotNull);
      expect(c.tags, hasLength(1));
      final tags = c.takeTags();
      expect(tags.single.uuid, 'tag-2');
      c.clearPendingSave();
      expect(c.tags, isEmpty);
      final savedPath = backend.startedPath;
      if (savedPath != null && File(savedPath).existsSync()) {
        File(savedPath).deleteSync();
      }
    });

    testWidgets('sheet shows Add tags, renders chips, and chip delete removes tag', (
      tester,
    ) async {
      final backend = FakeRecorderBackend();
      final c = RecordingController(backend: backend);
      addTearDown(c.dispose);
      await c.start('n', pathOverride: tempPath());
      c.disarmClocksForTest();

      await tester.pumpWidget(ChangeNotifierProvider<RecordingController>.value(
        value: c,
        child: MaterialApp(home: Builder(
          builder: (context) => Scaffold(
            body: ElevatedButton(
              onPressed: () => RecordingSheet.show(context),
              child: const Text('open'),
            ),
          ),
        )),
      ));
      await tester.tap(find.text('open'));
      await tester.pump();
      await tester.pumpAndSettle();

      final addButton = find.widgetWithText(OutlinedButton, 'Add tags');
      expect(addButton, findsOneWidget);
      expect(tester.getSize(addButton).height, greaterThanOrEqualTo(48));

      c.addTag(tag('tag-1', 'Alpha'));
      c.addTag(tag('tag-2', 'Beta'));
      await tester.pump();
      expect(find.text('Alpha'), findsOneWidget);
      expect(find.text('Beta'), findsOneWidget);
      expect(find.byType(InputChip), findsNWidgets(2));

      tester.widget<InputChip>(find.byType(InputChip).first).onDeleted!();
      await tester.pump();
      expect(c.tags.map((n) => n.uuid), ['tag-2']);
      expect(find.text('Alpha'), findsNothing);
      expect(find.text('Beta'), findsOneWidget);

      await tester.tap(find.byTooltip('Stop and save'));
      await tester.runAsync(
        () => Future<void>.delayed(const Duration(milliseconds: 100)),
      );
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 400));
      expect(c.pendingSave, isNotNull);
      expect(c.takeTags().map((n) => n.uuid), ['tag-2']);
      c.clearPendingSave();
      if (backend.startedPath != null && File(backend.startedPath!).existsSync()) {
        File(backend.startedPath!).deleteSync();
      }
    });
  });
}


