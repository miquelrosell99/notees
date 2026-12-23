import 'package:flutter_test/flutter_test.dart';
import 'package:notees/domain/services/workflow_rule_validation.dart';

void main() {
  const propertyId = '00000000-0000-7000-8000-000000000001';
  const classId = '00000000-0000-7000-8000-000000000002';

  test('valid criteria and actions compile and validate', () {
    expect(validateWorkflowCriteria(emptyWorkflowCriteria), isNull);
    expect(
      validateWorkflowRule(
        name: 'Review papers',
        criteriaText: emptyWorkflowCriteria,
        actions: [
          {
            'type': 'property.set',
            'propertySchemaId': propertyId,
            'value': 'review',
            'idx': 0,
          },
          {'type': 'class.assign', 'classId': classId},
        ],
      ),
      isNull,
    );
    expect(parseWorkflowActionValue(''), isNull);
    expect(parseWorkflowActionValue('true'), isTrue);
    expect(parseWorkflowActionValue('review'), 'review');
  });

  test('criteria, action ids, and idx fail before submission', () {
    expect(
      validateWorkflowCriteria(
        '{"version":2,"scope":{"type":"entire_workspace"},"root":{"type":"group","logic":"and","children":[]},"aggregation":{"dimensions":[],"measures":[{"function":"count","kind":"node"}]}}',
      ),
      contains('must not carry an aggregation'),
    );
    expect(
      validateWorkflowRule(
        name: 'Bad action',
        criteriaText: emptyWorkflowCriteria,
        actions: [
          {
            'type': 'property.set',
            'propertySchemaId': 'bad',
            'value': null,
            'idx': -1,
          },
        ],
      ),
      'Property actions need a property-schema uuid.',
    );
    expect(
      validateWorkflowRule(
        name: 'Bad idx',
        criteriaText: emptyWorkflowCriteria,
        actions: [
          {
            'type': 'property.set',
            'propertySchemaId': propertyId,
            'value': null,
            'idx': -1,
          },
        ],
      ),
      'Property actions need an integer idx ≥ 0.',
    );
  });
}
