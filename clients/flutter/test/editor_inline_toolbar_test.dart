import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/features/editor/widgets/editor_inline_toolbar.dart';

void main() {
  testWidgets(
    'primary commands fit a phone and audio invokes its real action',
    (tester) async {
      tester.view.physicalSize = const Size(390, 220);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      final actions = <EditorAction>[];
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: Align(
              alignment: Alignment.bottomCenter,
              child: EditorInlineToolbar(onAction: actions.add),
            ),
          ),
        ),
      );

      for (final tooltip in [
        'Bold',
        'Italic',
        'Heading',
        'Task',
        'Link to node',
        'Insert image',
        'Record audio',
        'More commands',
      ]) {
        expect(find.byTooltip(tooltip), findsOneWidget);
      }
      expect(
        tester.getCenter(find.byTooltip('More commands')).dx,
        lessThan(390),
      );
      expect(find.byTooltip('Underline'), findsNothing);

      await tester.tap(find.byTooltip('Record audio'));
      expect(actions, [EditorAction.audio]);
    },
  );
}
