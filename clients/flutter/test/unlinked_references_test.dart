import 'package:flutter_test/flutter_test.dart';
import 'package:notees/domain/services/unlinked_references.dart';

void main() {
  test('promote splits the first literal run and preserves text marks', () {
    final result = promoteMentionInAst(
      [
        {'type': 'text', 'text': 'before '},
        {
          'type': 'text',
          'text': 'see Project Atlas now',
          'marks': ['bold'],
        },
      ],
      'Project Atlas',
      'target-id',
    );

    expect(result, [
      {'type': 'text', 'text': 'before '},
      {
        'type': 'text',
        'text': 'see ',
        'marks': ['bold'],
      },
      {'type': 'mention', 'targetNodeId': 'target-id'},
      {
        'type': 'text',
        'text': ' now',
        'marks': ['bold'],
      },
    ]);
  });

  test(
    'promote searches quote children and stays inert after a missed name',
    () {
      final quote = {
        'type': 'quote',
        'children': [
          {'type': 'text', 'text': 'Project Atlas in a quote'},
        ],
      };
      final result = promoteMentionInAst([quote], 'Project Atlas', 'target-id');
      expect(result?.single['children'], [
        {'type': 'mention', 'targetNodeId': 'target-id'},
        {'type': 'text', 'text': ' in a quote'},
      ]);
      expect(
        promoteMentionInAst([quote], 'Renamed elsewhere', 'target-id'),
        isNull,
      );
    },
  );
}
