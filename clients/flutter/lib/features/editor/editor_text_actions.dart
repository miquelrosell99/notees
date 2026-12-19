import 'package:material_ui/material_ui.dart';

TextSelection editorSelectionOrEnd(TextEditingValue value) =>
    value.selection.isValid
    ? value.selection
    : TextSelection.collapsed(offset: value.text.length);

TextEditingValue wrapEditorText(TextEditingValue value, String marker) {
  final selection = editorSelectionOrEnd(value);
  final start = selection.start;
  final end = selection.end;
  final text = value.text;

  if (!selection.isCollapsed) {
    final selected = text.substring(start, end);
    if (selected.startsWith(marker) &&
        selected.endsWith(marker) &&
        selected.length >= marker.length * 2) {
      final replacement = selected.substring(
        marker.length,
        selected.length - marker.length,
      );
      return value.copyWith(
        text: text.replaceRange(start, end, replacement),
        selection: TextSelection(
          baseOffset: start,
          extentOffset: start + replacement.length,
        ),
      );
    }
    final hasOuterMarkers =
        start >= marker.length &&
        end + marker.length <= text.length &&
        text.substring(start - marker.length, start) == marker &&
        text.substring(end, end + marker.length) == marker;
    if (hasOuterMarkers) {
      final replacement = text
          .replaceRange(end, end + marker.length, '')
          .replaceRange(start - marker.length, start, '');
      return value.copyWith(
        text: replacement,
        selection: TextSelection(
          baseOffset: start - marker.length,
          extentOffset: end - marker.length,
        ),
      );
    }
    final replacement = '$marker$selected$marker';
    return value.copyWith(
      text: text.replaceRange(start, end, replacement),
      selection: TextSelection(
        baseOffset: start + marker.length,
        extentOffset: end + marker.length,
      ),
    );
  }

  final replacement = '$marker$marker';
  return value.copyWith(
    text: text.replaceRange(start, start, replacement),
    selection: TextSelection.collapsed(offset: start + marker.length),
  );
}

TextEditingValue toggleEditorLinePrefix(TextEditingValue value, String prefix) {
  final selection = editorSelectionOrEnd(value);
  final cursor = selection.start;
  final text = value.text;
  final previousBreak = text.lastIndexOf('\n', cursor == 0 ? 0 : cursor - 1);
  final lineStart = previousBreak == -1 ? 0 : previousBreak + 1;
  final hasPrefix = text.startsWith(prefix, lineStart);
  final replacement = hasPrefix
      ? text.replaceRange(lineStart, lineStart + prefix.length, '')
      : text.replaceRange(lineStart, lineStart, prefix);
  final offset = hasPrefix
      ? (cursor - prefix.length).clamp(lineStart, replacement.length)
      : (cursor + prefix.length).clamp(0, replacement.length);
  return value.copyWith(
    text: replacement,
    selection: TextSelection.collapsed(offset: offset),
  );
}
