import 'package:yaml/yaml.dart';

class MarkdownFrontmatter {
  const MarkdownFrontmatter({required this.metadata, required this.body});

  final Map<String, dynamic> metadata;
  final String body;
}

Object? _yamlValue(Object? value) => switch (value) {
  YamlMap() => <String, dynamic>{
    for (final entry in value.entries) '${entry.key}': _yamlValue(entry.value),
  },
  YamlList() => [for (final item in value) _yamlValue(item)],
  _ => value,
};

MarkdownFrontmatter parseMarkdownFrontmatter(String content) {
  final match = RegExp(
    r'^\s*(---|\+\+\+)\s*\n(.*?)\n\s*\1\s*\n?(.*)$',
    dotAll: true,
  ).firstMatch(content);
  if (match == null) {
    return MarkdownFrontmatter(metadata: const {}, body: content);
  }
  final source = match.group(2) ?? '';
  final body = (match.group(3) ?? '').replaceFirst(RegExp(r'^\n+'), '');
  if (source.trim().isEmpty) {
    return MarkdownFrontmatter(metadata: const {}, body: body);
  }
  final Object? loaded;
  try {
    loaded = loadYaml(source);
  } catch (error) {
    throw FormatException('Invalid frontmatter YAML: $error');
  }
  final metadata = _yamlValue(loaded);
  return MarkdownFrontmatter(
    metadata: metadata is Map<String, dynamic>
        ? {
            for (final entry in metadata.entries)
              entry.key.toLowerCase(): entry.value,
          }
        : const {},
    body: body,
  );
}

String extractMarkdownTitle(Map<String, dynamic> metadata, String body) {
  final title = metadata['title'];
  if (title != null) return '$title';
  final name = metadata['name'];
  if (name != null) return '$name';
  final firstLine = body.trim().split('\n').first.trim();
  if (firstLine.startsWith('# ')) return firstLine.substring(2).trim();
  return 'Untitled';
}

final _markers = [
  ('**', 'bold'),
  ('__', 'bold'),
  ('~~', 'strike'),
  ('==', 'highlight'),
  ('`', 'code'),
  ('*', 'italic'),
  ('_', 'italic'),
];

({int index, String token, String mark})? _earliestMarker(String text) {
  for (var index = 0; index < text.length; index++) {
    for (final marker in _markers) {
      if (text.startsWith(marker.$1, index)) {
        return (index: index, token: marker.$1, mark: marker.$2);
      }
    }
  }
  return null;
}

void _pushText(
  List<Map<String, dynamic>> output,
  String text,
  List<String> marks,
) {
  if (text.isEmpty) return;
  output.add({
    'type': 'text',
    'text': text,
    if (marks.isNotEmpty) 'marks': [...marks],
  });
}

void _parseInlineInto(
  String text,
  List<String> marks,
  List<Map<String, dynamic>> output,
) {
  final found = _earliestMarker(text);
  if (found == null) {
    _pushText(output, text, marks);
    return;
  }
  _pushText(output, text.substring(0, found.index), marks);
  final rest = text.substring(found.index + found.token.length);
  final close = rest.indexOf(found.token);
  if (close < 0) {
    _pushText(output, found.token, marks);
    _parseInlineInto(rest, marks, output);
    return;
  }
  final innerMarks = marks.contains(found.mark)
      ? marks
      : [...marks, found.mark];
  _parseInlineInto(rest.substring(0, close), innerMarks, output);
  _parseInlineInto(rest.substring(close + found.token.length), marks, output);
}

bool _sameMarks(List<String> left, List<String> right) {
  if (left.length != right.length) return false;
  for (var index = 0; index < left.length; index++) {
    if (left[index] != right[index]) return false;
  }
  return true;
}

List<Map<String, dynamic>> markdownInlineToAst(String text) {
  final parsed = <Map<String, dynamic>>[];
  _parseInlineInto(text, const [], parsed);
  final merged = <Map<String, dynamic>>[];
  for (final token in parsed) {
    if (merged.isNotEmpty) {
      final previous = merged.last;
      final previousMarks =
          (previous['marks'] as List?)?.cast<String>() ?? const [];
      final marks = (token['marks'] as List?)?.cast<String>() ?? const [];
      if (_sameMarks(previousMarks, marks)) {
        previous['text'] = '${previous['text']}${token['text']}';
        continue;
      }
    }
    merged.add(token);
  }
  return merged;
}

List<Map<String, dynamic>> markdownBlockAst(String markdown) {
  final output = <Map<String, dynamic>>[];
  var paragraph = <String>[];
  void flushParagraph() {
    for (var index = 0; index < paragraph.length; index++) {
      if (index > 0) output.add({'type': 'hard_break'});
      output.addAll(markdownInlineToAst(paragraph[index]));
    }
    paragraph = [];
  }

  for (final line in markdown.split('\n')) {
    if (line.trim().isEmpty) {
      flushParagraph();
      continue;
    }
    final heading = RegExp(r'^(#{1,6})[ \t]+(.*)$').firstMatch(line);
    if (heading != null) {
      flushParagraph();
      output.add({
        'type': 'heading',
        'children': markdownInlineToAst(heading.group(2)!),
      });
      continue;
    }
    paragraph.add(line);
  }
  flushParagraph();
  return output;
}
