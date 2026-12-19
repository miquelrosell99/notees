import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/features/editor/widgets/ast_rich_text.dart';

void main() {
  testWidgets('ambient block text follows the active color scheme', (tester) async {
    Future<void> pump(ThemeData theme) => tester.pumpWidget(
          MaterialApp(
            theme: theme,
            home: const Scaffold(
              body: AstRichText(
                source: '[{"type":"text","text":"Readable"}]',
              ),
            ),
          ),
        );

    final light = ThemeData.light();
    await pump(light);
    RichText richText() => tester.widget<RichText>(
          find.byWidgetPredicate(
            (widget) =>
                widget is RichText &&
                widget.text.toPlainText().contains('Readable'),
          ),
        );
    expect(richText().text.style?.color, light.colorScheme.onSurface);

    final dark = ThemeData.dark();
    await pump(dark);
    await tester.pump(const Duration(milliseconds: 250));
    expect(richText().text.style?.color, dark.colorScheme.onSurface);
  });
}
