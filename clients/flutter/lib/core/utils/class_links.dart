import 'ast_stringifier.dart';

Set<String> inlineLinkedClassIds(Object? source) {
  final found = <String>{};
  try {
    void walk(List<dynamic> tokens) {
      for (final token in tokens) {
        if (token is! Map) continue;
        if (token['type'] == 'class_link' && token['classId'] is String) {
          found.add(token['classId'] as String);
        }
        final children = token['children'];
        if (children is List) walk(children);
      }
    }

    walk(contentTokensFromSource(source));
  } catch (_) {
    return const {};
  }
  return found;
}

List<Map<String, dynamic>> dissolveClassLinks(
  List<Map<String, dynamic>> tokens,
  String classId,
  String label,
) {
  List<Map<String, dynamic>> walk(List<Map<String, dynamic>> entries) => [
    for (final token in entries)
      if (token['type'] == 'class_link' && token['classId'] == classId)
        {
          'type': 'text',
          'text': token['displayText'] is String
              ? token['displayText'] as String
              : label,
        }
      else if (token['children'] is List)
        {
          ...token,
          'children': walk(
            (token['children'] as List)
                .whereType<Map<String, dynamic>>()
                .toList(),
          ),
        }
      else
        token,
  ];
  return walk(tokens);
}
