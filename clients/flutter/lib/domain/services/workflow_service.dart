import 'dart:convert';

import 'package:cryptography/cryptography.dart';
import 'package:uuid/uuid.dart';

import '../../core/constants/system.dart';
import '../../data/repositories/node_repository.dart';
import 'source_matrix.dart';
import 'sync_v2_service.dart';
import 'undo_journal.dart';

enum WorkflowState { available, installed, disabled }

class WorkflowOpStep {
  const WorkflowOpStep(this.opType, this.payload);

  final String opType;
  final Map<String, dynamic> payload;
}

String workflowEntityId(String kind, String key) {
  final bytes = Sha256()
      .toSync()
      .hashSync(utf8.encode('notees:workflow:research:$kind:$key'))
      .bytes;
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  final hex = bytes
      .take(16)
      .map((byte) => byte.toRadixString(16).padLeft(2, '0'))
      .join();
  return '${hex.substring(0, 8)}-${hex.substring(8, 12)}-${hex.substring(12, 16)}-${hex.substring(16, 20)}-${hex.substring(20)}';
}

final researchAnchorId = workflowEntityId('tag', 'research');
final comparisonClassId = workflowEntityId('class', 'comparison');

final _classSpecs = {
  'synthesis': (
    'Synthesis',
    'mdiGraphOutline',
    'A synthesis — a named analytical move over live embedded evidence.',
  ),
  'comparison': (
    'Comparison',
    'mdiCompareHorizontal',
    'A deliberate comparison of disagreeing sources.',
  ),
  'source_instance': (
    'Source instance',
    'mdiFileTreeOutline',
    'A source in the context of one project — the rationale belongs to the use, not the source.',
  ),
};

final _schemaSpecs = <Map<String, dynamic>>[
  {
    'key': 'status',
    'name': 'Status',
    'type': 'select',
    'scope': 'question',
    'bindTo': 'question',
    'options': [
      ('stillOpen', 'still open'),
      ('partlyAddressed', 'partly addressed'),
      ('inPreparation', 'in preparation'),
      ('setAside', 'set aside'),
    ],
  },
  {
    'key': 'move',
    'name': 'Move',
    'type': 'select',
    'scope': 'synthesis',
    'bindTo': 'synthesis',
    'options': [
      ('pattern', 'pattern'),
      ('tension', 'tension'),
      ('gap', 'gap'),
      ('emergingClaim', 'emerging claim'),
    ],
  },
  {
    'key': 'guidingInquiries',
    'name': 'Guiding inquiries',
    'type': 'text',
    'multi': true,
    'scope': 'project',
  },
  {
    'key': 'whyItBelongs',
    'name': 'Why it belongs',
    'type': 'text',
    'scope': 'source_instance',
  },
  {
    'key': 'readingPurpose',
    'name': 'Reading purpose',
    'type': 'text',
    'scope': 'source_instance',
  },
  {
    'key': 'whatItContributed',
    'name': 'What it contributed',
    'type': 'text',
    'scope': 'source_instance',
  },
  {
    'key': 'engagement',
    'name': 'Engagement',
    'type': 'select',
    'scope': 'source_instance',
    'options': [
      ('encountered', 'encountered'),
      ('engaged', 'engaged'),
      ('extracted', 'extracted'),
      ('integrated', 'integrated'),
    ],
  },
  {
    'key': 'workingPosition',
    'name': 'Working position',
    'type': 'text',
    'scope': 'plan',
  },
  {
    'key': 'complication',
    'name': 'Complication',
    'type': 'text',
    'scope': 'plan',
  },
  {'key': 'unresolved', 'name': 'Unresolved', 'type': 'text', 'scope': 'plan'},
  {
    'key': 'objective',
    'name': 'Objective',
    'type': 'text',
    'scope': 'source',
    'bindTo': 'source',
    'hideWhenEmpty': true,
  },
  {
    'key': 'method',
    'name': 'Method',
    'type': 'text',
    'scope': 'source',
    'bindTo': 'source',
    'hideWhenEmpty': true,
  },
  {
    'key': 'results',
    'name': 'Results',
    'type': 'text',
    'scope': 'source',
    'bindTo': 'source',
    'hideWhenEmpty': true,
  },
  {
    'key': 'conclusions',
    'name': 'Conclusions',
    'type': 'text',
    'scope': 'source',
    'bindTo': 'source',
    'hideWhenEmpty': true,
  },
  {
    'key': 'limitations',
    'name': 'Limitations',
    'type': 'text',
    'scope': 'source',
    'bindTo': 'source',
    'hideWhenEmpty': true,
  },
];

final _templateSpecs = <Map<String, dynamic>>[
  {
    'key': 'writingPlan',
    'title': 'Writing plan — {{name}}',
    'bindTo': 'plan',
    'tagAnchor': true,
    'body': [
      {
        'key': 'chosenMaterial',
        'text': 'Chosen material',
        'heading': true,
        'children': [
          {
            'key': 'chosenMaterialPlaceholder',
            'text':
                'Embed the syntheses, notes, and concepts this plan draws on — live, so the plan never drifts from the research.',
          },
        ],
      },
      {
        'key': 'workingPositionCarrier',
        'text': 'The argument as it stands.',
        'graft': 'workingPosition',
      },
      {
        'key': 'complicationCarrier',
        'text': 'The strongest counterpressure or gap.',
        'graft': 'complication',
      },
      {
        'key': 'unresolvedCarrier',
        'text': 'What you still owe the reader.',
        'graft': 'unresolved',
      },
      {
        'key': 'detailedOutline',
        'text': 'Detailed outline',
        'heading': true,
        'children': [
          {'key': 'outlineStarter', 'text': '1.'},
        ],
      },
    ],
  },
  {
    'key': 'comparison',
    'title': 'Comparison',
    'bindTo': 'comparison',
    'body': [
      {
        'key': 'question',
        'text': 'Question',
        'heading': true,
        'children': [
          {
            'key': 'questionStarter',
            'text': 'What are these sources disagreeing about?',
          },
        ],
      },
      {
        'key': 'sources',
        'text': 'Sources',
        'heading': true,
        'children': [
          {
            'key': 'sourcesPlaceholder',
            'text':
                'Embed the compared sources or their key notes — the evidence lives beside the claim.',
          },
        ],
      },
      {
        'key': 'consequentialDifference',
        'text': 'Consequential difference',
        'heading': true,
        'children': [
          {
            'key': 'differenceStarter',
            'text':
                'Explain the disagreement through methods, definitions, or populations.',
          },
        ],
      },
      {
        'key': 'blankVsNotAddressed',
        'text': 'Blank vs. not-addressed',
        'heading': true,
        'children': [
          {
            'key': 'blankReminder',
            'text':
                'A blank field is unread or not-addressed — only the second is a literature gap. Say which one you mean.',
          },
        ],
      },
    ],
  },
];

String _classId(String key) => switch (key) {
  'synthesis' ||
  'comparison' ||
  'source_instance' => workflowEntityId('class', key),
  'question' => SystemClassUuids.question,
  'plan' => SystemClassUuids.plan,
  'project' => SystemClassUuids.project,
  'source' => SystemClassUuids.source,
  _ => throw ArgumentError.value(key, 'classKey'),
};

List<Map<String, dynamic>> _textAst(String text) => [
  {'type': 'text', 'text': text},
];

List<WorkflowOpStep> planWorkflowToggle(String target) {
  if (target == 'disabled') {
    return [
      WorkflowOpStep('object.update', {
        'objectId': researchAnchorId,
        'active': false,
      }),
      for (final key in _classSpecs.keys)
        WorkflowOpStep('object.update', {
          'objectId': workflowEntityId('class', key),
          'active': false,
        }),
      for (final template in _templateSpecs)
        WorkflowOpStep('object.update', {
          'objectId': workflowEntityId('template', template['key'] as String),
          'active': false,
        }),
    ];
  }
  final steps = <WorkflowOpStep>[
    WorkflowOpStep('object.create', {
      'objectId': researchAnchorId,
      'parentId': null,
      'contentAst': _textAst('Research'),
    }),
    for (final entry in _classSpecs.entries)
      WorkflowOpStep('class.create', {
        'classId': workflowEntityId('class', entry.key),
        'contentAst': _textAst(entry.value.$1),
        'icon': entry.value.$2,
        'description': entry.value.$3,
      }),
  ];
  for (final schema in _schemaSpecs) {
    final key = schema['key'] as String;
    steps.add(
      WorkflowOpStep('propertySchema.create', {
        'propertySchemaId': workflowEntityId('schema', key),
        'name': schema['name'],
        'type': schema['type'],
        'multi': schema['multi'] ?? false,
        'scopeClassIds': [_classId(schema['scope'] as String)],
        if (schema['options'] case final options?)
          'options': [
            for (final option in options)
              {
                'id': workflowEntityId('schema', '$key:${option.$1}'),
                'label': option.$2,
              },
          ],
        if (schema['hideWhenEmpty'] == true) 'hideWhenEmpty': true,
      }),
    );
  }
  for (final schema in _schemaSpecs) {
    if (schema['bindTo'] == null) continue;
    steps.add(
      WorkflowOpStep('class.property.set', {
        'classId': _classId(schema['bindTo'] as String),
        'propertySchemaId': workflowEntityId('schema', schema['key'] as String),
      }),
    );
  }
  for (final template in _templateSpecs) {
    final key = template['key'] as String;
    final bindTo = template['bindTo'] as String;
    final templateId = workflowEntityId('template', key);
    steps.add(
      WorkflowOpStep('object.create', {
        'objectId': templateId,
        'parentId': null,
        'classIds': [SystemClassUuids.template, _classId(bindTo)],
        if (template['tagAnchor'] == true) 'tagIds': [researchAnchorId],
        'contentAst': _textAst(template['title'] as String),
      }),
    );
    final grafts = <(String, String)>[];
    void emitBlocks(
      List<Map<String, dynamic>> blocks,
      String parentId,
      String prefix,
    ) {
      for (final block in blocks) {
        final blockKey = block['key'] as String;
        final path = prefix.isEmpty ? blockKey : '$prefix/$blockKey';
        final blockId = workflowEntityId('template', '$key/$path');
        steps.add(
          WorkflowOpStep('object.create', {
            'objectId': blockId,
            'parentId': parentId,
            'contentAst': block['heading'] == true
                ? [
                    {
                      'type': 'heading',
                      'children': _textAst(block['text'] as String),
                    },
                  ]
                : _textAst(block['text'] as String),
          }),
        );
        if (block['graft'] case final graft?) {
          grafts.add((graft as String, blockId));
        }
        if (block['children'] case final children?) {
          emitBlocks(
            (children as List).cast<Map<String, dynamic>>(),
            blockId,
            path,
          );
        }
      }
    }

    emitBlocks(
      (template['body'] as List).cast<Map<String, dynamic>>(),
      templateId,
      '',
    );
    for (final graft in grafts) {
      steps.add(
        WorkflowOpStep('property.set', {
          'objectId': templateId,
          'propertySchemaId': workflowEntityId('schema', graft.$1),
          'value': {'nodeId': graft.$2},
          'idx': 0,
        }),
      );
    }
    steps.add(
      WorkflowOpStep('property.set', {
        'objectId': _classId(bindTo),
        'propertySchemaId': SystemPropertyUuids.hasTemplate,
        'value': {'nodeId': templateId},
        'elementId': workflowEntityId('template', '$key:hasTemplate'),
        'idx': 0,
      }),
    );
  }
  return steps;
}

class WorkflowService {
  const WorkflowService(this._sync);

  final SyncV2Service _sync;

  Future<WorkflowState> state() async {
    final anchor = await _sync.getCachedNode(researchAnchorId);
    if (anchor == null) return WorkflowState.available;
    return anchor.isArchived || anchor.isDeleted
        ? WorkflowState.disabled
        : WorkflowState.installed;
  }

  Future<({int applied, int skipped})> materialize(String target) async {
    final steps = planWorkflowToggle(target);
    final specs = <UndoOpSpec>[];
    var skipped = 0;
    for (final step in steps) {
      if (await _converged(step)) {
        skipped++;
        continue;
      }
      final payload = await _payloadForApply(step);
      specs.add(
        UndoOpSpec(
          opType:
              (step.opType == 'class.create' ||
                      step.opType == 'object.create') &&
                  payload['active'] == true &&
                  payload.length == 2
              ? 'object.update'
              : step.opType,
          payload: payload,
          affectedNodeIds: [
            for (final key in [
              'objectId',
              'classId',
              'propertySchemaId',
              'parentId',
            ])
              if (payload[key] is String) payload[key] as String,
          ],
        ),
      );
    }
    if (specs.isNotEmpty) {
      await _sync.emitLocalBatch(verb: '$target research workflow', ops: specs);
      await _sync.flush();
    }
    return (applied: specs.length, skipped: skipped);
  }

  Future<bool> _converged(WorkflowOpStep step) async {
    final payload = step.payload;
    switch (step.opType) {
      case 'object.create':
      case 'class.create':
        final id = payload['objectId'] ?? payload['classId'];
        final node = await _sync.getCachedNode(id as String);
        return node != null && !node.isArchived && !node.isDeleted;
      case 'propertySchema.create':
        return await _sync.cache.getPropertySchema(
              payload['propertySchemaId'] as String,
            ) !=
            null;
      case 'class.property.set':
        final bindings = await _sync.cache.getClassBindingDefinitions(
          payload['classId'] as String,
        );
        return bindings.direct.any(
          (binding) => binding.propertyUuid == payload['propertySchemaId'],
        );
      case 'property.set':
        final rows = await _sync.cache.getEffectiveProperties(
          payload['objectId'] as String,
        );
        final candidates = rows.where(
          (row) => row.propertySchemaId == payload['propertySchemaId'],
        );
        if (payload['elementId'] is String) {
          return candidates.any((row) => row.elementId == payload['elementId']);
        }
        return candidates.any(
          (row) =>
              row.source == 'authored' &&
              jsonEncode(row.value) == jsonEncode(payload['value']),
        );
      case 'object.update':
        final node = await _sync.getCachedNode(payload['objectId'] as String);
        return node == null || node.isArchived || node.isDeleted;
      default:
        return false;
    }
  }

  Future<Map<String, dynamic>> _payloadForApply(WorkflowOpStep step) async {
    final payload = step.payload;
    if (step.opType case 'object.create' || 'class.create') {
      final id = payload['objectId'] ?? payload['classId'];
      final existing = await _sync.getCachedNode(id as String);
      if (existing != null) {
        return {'objectId': id, 'active': true};
      }
    }
    return payload;
  }

  Future<int> instanceCount() async {
    final templateIds = _templateSpecs
        .map(
          (template) => workflowEntityId('template', template['key'] as String),
        )
        .toSet();
    final memberIds = <String>{};
    for (final classKey in _classSpecs.keys) {
      final members = await _sync.cache.getClassMembers(
        workflowEntityId('class', classKey),
      );
      for (final node in members) {
        if (node.isClass || templateIds.contains(node.uuid)) continue;
        memberIds.add(node.uuid);
      }
    }
    return memberIds.length;
  }

  Future<String> createComparison(List<String> ids) async {
    if (await state() != WorkflowState.installed) {
      throw StateError('The research workflow is not installed.');
    }
    final rows = (await SourceMatrixService(
      NodeRepository(dio: _sync.dio, syncService: _sync),
    ).load(ids)).rows;
    final id = const Uuid().v7();
    final specs = <UndoOpSpec>[
      UndoOpSpec(
        opType: 'object.create',
        payload: {
          'objectId': id,
          'isEmbedded': false,
          'classIds': [comparisonClassId],
          'contentAst': _textAst(
            comparisonTitleFor(rows.map((row) => row.title)),
          ),
        },
        affectedNodeIds: [id],
      ),
      for (final row in rows)
        UndoOpSpec(
          opType: 'object.create',
          payload: {
            'objectId': const Uuid().v7(),
            'parentId': id,
            'contentAst': [
              {'type': 'embed_ref', 'nodeId': row.id},
            ],
          },
          affectedNodeIds: [id, row.id],
        ),
    ];
    await _sync.emitLocalBatch(verb: 'create comparison', ops: specs);
    await _sync.flush();
    return id;
  }
}
