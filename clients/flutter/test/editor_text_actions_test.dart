import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:notees/features/editor/editor_text_actions.dart';

void main() {
  test('collapsed formatting places the caret between the markers', () {
    final result = wrapEditorText(
      const TextEditingValue(
        text: 'hello ',
        selection: TextSelection.collapsed(offset: 6),
      ),
      '**',
    );

    expect(result.text, 'hello ****');
    expect(result.selection.baseOffset, 8);
    expect(result.selection.isCollapsed, isTrue);
  });

  test(
    'selected formatting preserves the selected inner text for a second toggle',
    () {
      final wrapped = wrapEditorText(
        const TextEditingValue(
          text: 'hello',
          selection: TextSelection(baseOffset: 0, extentOffset: 5),
        ),
        '**',
      );
      expect(wrapped.text, '**hello**');
      expect(wrapped.selection.baseOffset, 2);
      expect(wrapped.selection.extentOffset, 7);

      final unwrapped = wrapEditorText(wrapped, '**');
      expect(unwrapped.text, 'hello');
      expect(unwrapped.selection.baseOffset, 0);
      expect(unwrapped.selection.extentOffset, 5);
    },
  );

  test('an invalid selection formats at the end instead of throwing', () {
    final result = wrapEditorText(
      const TextEditingValue(
        text: 'abc',
        selection: TextSelection.collapsed(offset: -1),
      ),
      '`',
    );

    expect(result.text, 'abc``');
    expect(result.selection.baseOffset, 4);
  });

  test('bullet toggles off without stacking another prefix', () {
    const initial = TextEditingValue(
      text: '- item',
      selection: TextSelection.collapsed(offset: 2),
    );
    final result = toggleEditorLinePrefix(initial, '- ');

    expect(result.text, 'item');
    expect(result.selection.baseOffset, 0);
  });
}
