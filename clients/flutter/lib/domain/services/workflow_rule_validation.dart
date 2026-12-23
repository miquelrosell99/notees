import 'dart:convert';

import '../models/relay/operation_payloads.dart';
import '../query/query_ast.dart';
import '../query/query_compiler.dart';

const workflowTriggerOpTypes = [
  'object.create',
  'property.set',
  'class.assign',
];
const maxWorkflowActions = 10;
const emptyWorkflowCriteria = '''{
  "version": 2,
  "scope": {
    "type": "entire_workspace"
  },
  "root": {
    "type": "group",
    "logic": "and",
    "children": []
  }
}''';

final _uuidPattern = RegExp(
  r'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$',
);

String? validateWorkflowCriteria(String text) {
  try {
    final ast = QueryAst.parse(jsonDecode(text));
    if (ast.aggregation != null) {
      return 'criteria must not carry an aggregation — it is a node filter, not a grouped report';
    }
    compile(ast);
    return null;
  } catch (error) {
    return error.toString();
  }
}

dynamic parseWorkflowActionValue(String text) {
  if (text.trim().isEmpty) return null;
  try {
    return jsonDecode(text);
  } catch (_) {
    return text;
  }
}

String workflowActionOpType(Map<String, dynamic> action) =>
    action['type'] == 'class.assign' ? 'object.create' : 'property.set';

Map<String, dynamic> workflowActionPayload(
  Map<String, dynamic> action,
  String nodeId,
) {
  if (action['type'] == 'class.assign') {
    return {
      'objectId': nodeId,
      'classIds': [action['classId']],
    };
  }
  return {
    'objectId': nodeId,
    'propertySchemaId': action['propertySchemaId'],
    'value': action['value'],
    'idx': action['idx'] ?? 0,
  };
}

String? validateWorkflowRule({
  required String name,
  required String criteriaText,
  required List<Map<String, dynamic>> actions,
}) {
  if (name.trim().isEmpty || name.trim().length > 120) {
    return 'Name is required (1–120 characters).';
  }
  final criteriaError = validateWorkflowCriteria(criteriaText);
  if (criteriaError != null) return 'Criteria: $criteriaError';
  if (actions.isEmpty) return 'At least one action is required.';
  if (actions.length > maxWorkflowActions) {
    return 'At most $maxWorkflowActions actions per rule.';
  }
  for (final action in actions) {
    if (action['type'] == 'property.set') {
      final schemaId = action['propertySchemaId'];
      if (schemaId is! String || !_uuidPattern.hasMatch(schemaId)) {
        return 'Property actions need a property-schema uuid.';
      }
      final idx = action['idx'];
      if (idx is! int || idx < 0) {
        return 'Property actions need an integer idx ≥ 0.';
      }
    } else if (action['type'] == 'class.assign') {
      final classId = action['classId'];
      if (classId is! String || !_uuidPattern.hasMatch(classId)) {
        return 'Class actions need a class uuid.';
      }
    } else {
      return 'Unknown action type.';
    }
    try {
      OperationPayloads.validatePayload(
        workflowActionOpType(action),
        workflowActionPayload(action, '00000000-0000-7000-8000-000000000000'),
      );
    } catch (error) {
      return error.toString();
    }
  }
  return null;
}
