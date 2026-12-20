import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:notees/domain/services/source_input.dart';

void main() {
  final data =
      jsonDecode(
            File(
              '../../packages/domain/fixtures/sources/source-input.json',
            ).readAsStringSync(),
          )
          as Map<String, dynamic>;

  for (final vector in (data['vectors'] as List).cast<Map<String, dynamic>>()) {
    test(vector['name'] as String, () {
      final result = classifySourceInput(vector['input'] as String);
      final expected = vector['expect'];
      if (expected == null) {
        expect(result, isNull);
        return;
      }
      final fields = expected as Map<String, dynamic>;
      expect(result, isNotNull);
      expect(result!.kind.name, fields['kind']);
      expect(result.value, fields['value'] ?? fields['url']);
    });
  }
}
