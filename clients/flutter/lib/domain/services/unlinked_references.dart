List<Map<String, dynamic>>? promoteMentionInAst(
  List<dynamic> ast,
  String targetName,
  String targetId,
) {
  final name = targetName.trim();
  if (name.isEmpty) return null;

  List<Map<String, dynamic>> replacement(Map<String, dynamic> run, int at) {
    final text = run['text'] as String;
    final marks = run['marks'];
    final result = <Map<String, dynamic>>[];
    final before = text.substring(0, at);
    final after = text.substring(at + name.length);
    if (before.isNotEmpty) {
      result.add({
        'type': 'text',
        'text': before,
        if (marks is List && marks.isNotEmpty) 'marks': marks,
      });
    }
    result.add({'type': 'mention', 'targetNodeId': targetId});
    if (after.isNotEmpty) {
      result.add({
        'type': 'text',
        'text': after,
        if (marks is List && marks.isNotEmpty) 'marks': marks,
      });
    }
    return result;
  }

  for (var index = 0; index < ast.length; index++) {
    final token = ast[index];
    if (token is! Map<String, dynamic>) continue;
    if (token['type'] == 'text' && token['text'] is String) {
      final at = (token['text'] as String).indexOf(name);
      if (at == -1) continue;
      return [
        ...ast.sublist(0, index),
        ...replacement(token, at),
        ...ast.sublist(index + 1),
      ];
    }
    if (token['type'] == 'quote' || token['type'] == 'heading') {
      final children = token['children'];
      if (children is! List) continue;
      for (var childIndex = 0; childIndex < children.length; childIndex++) {
        final child = children[childIndex];
        if (child is! Map<String, dynamic> ||
            child['type'] != 'text' ||
            child['text'] is! String) {
          continue;
        }
        final at = (child['text'] as String).indexOf(name);
        if (at == -1) continue;
        final nextChildren = [
          ...children.sublist(0, childIndex),
          ...replacement(child, at),
          ...children.sublist(childIndex + 1),
        ];
        return [
          ...ast.sublist(0, index),
          {...token, 'children': nextChildren},
          ...ast.sublist(index + 1),
        ];
      }
    }
  }
  return null;
}
