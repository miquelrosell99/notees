import 'package:flutter_test/flutter_test.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/models/workflow_rule.dart';
import 'package:notees/data/repositories/node_cache_repository.dart';
import 'package:notees/domain/models/relay/hlc.dart';
import 'package:notees/domain/models/relay/operation_envelope.dart';
import 'package:notees/domain/models/relay/operation_payloads.dart';
import 'package:notees/domain/services/relay_appliers.dart';
import 'package:notees/domain/services/workflow_evaluator.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  const workspaceId = '0192a000-0000-7000-8000-000000000001';
  const actorId = '0192a000-0000-7000-8000-000000000002';
  const paper = '0192a000-0000-7000-8000-0000000000c1';
  const book = '0192a000-0000-7000-8000-0000000000c2';
  const flagSchema = '0192a000-0000-7000-8000-0000000000d1';
  const seedSchema = '0192a000-0000-7000-8000-0000000000d2';
  const hop1Schema = '0192a000-0000-7000-8000-0000000000d3';
  const hop2Schema = '0192a000-0000-7000-8000-0000000000d4';

  late AppDatabase database;
  late RelayAppliers appliers;
  late WorkflowEvaluator evaluator;
  late List<WorkflowRule> rules;
  late List<OperationEnvelope> written;
  late List<WorkflowEvaluationRun> runs;
  late bool failWrites;
  late bool failRules;
  var clock = 0;

  OperationEnvelope envelope(
    String opType,
    Map<String, dynamic> payload, {
    List<String>? affectedNodeIds,
    String? client,
  }) {
    clock += 1;
    return OperationEnvelope(
      id: '0192a000-0000-7000-8000-${clock.toString().padLeft(12, '0')}',
      workspaceId: workspaceId,
      actorId: actorId,
      deviceId: 'workflow-test',
      client: client,
      hlc: Hlc(physical: clock, logical: 0),
      affectedNodeIds: affectedNodeIds ?? const [],
      opType: opType,
      payload: payload,
      timestamp: '2026-12-23T12:00:00.000Z',
    );
  }

  Map<String, dynamic> ast(List<Map<String, dynamic>> children) => {
    'version': 2,
    'scope': {'type': 'entire_workspace'},
    'root': {'type': 'group', 'logic': 'and', 'children': children},
  };

  WorkflowRule paperRule({
    String id = '11111111-0000-7000-8000-0000000000a1',
    String trigger = 'object.create',
    bool enabled = true,
    dynamic criteria,
    List<WorkflowAction>? actions,
  }) => WorkflowRule(
    id: id,
    workspaceId: workspaceId,
    name: 'flag papers',
    enabled: enabled,
    triggerOpType: trigger,
    criteria:
        criteria ??
        ast([
          {
            'type': 'member',
            'family': 'class',
            'op': 'in',
            'target': {
              'mode': 'ids',
              'ids': [paper],
            },
          },
        ]),
    actions:
        actions ??
        [
          WorkflowAction({
            'type': 'property.set',
            'propertySchemaId': flagSchema,
            'value': 'review',
            'idx': 0,
          }),
        ],
    createdAt: 0,
    updatedAt: 0,
  );

  Future<void> apply(OperationEnvelope value) => appliers.apply(value);

  Future<void> applyAndEvaluate(OperationEnvelope value) async {
    await apply(value);
    await evaluator.evaluate([value]);
  }

  Future<void> seedSchemas() async {
    await apply(
      envelope(
        'class.create',
        OperationPayloads.classCreate(classId: paper, name: 'Paper'),
      ),
    );
    await apply(
      envelope(
        'class.create',
        OperationPayloads.classCreate(classId: book, name: 'Book'),
      ),
    );
    for (final entry in [
      (flagSchema, 'flag'),
      (seedSchema, 'seed'),
      (hop1Schema, 'hop1'),
      (hop2Schema, 'hop2'),
    ]) {
      await apply(
        envelope(
          'propertySchema.create',
          OperationPayloads.propertySchemaCreate(
            propertySchemaId: entry.$1,
            name: entry.$2,
            type: 'text',
          ),
        ),
      );
    }
  }

  setUp(() async {
    clock = 0;
    final ffiDb = await databaseFactoryFfi.openDatabase(
      ':memory:',
      options: OpenDatabaseOptions(singleInstance: false),
    );
    database = AppDatabase.fromDatabase(ffiDb);
    await database.initializeSchema();
    appliers = RelayAppliers(NodeCacheRepository(database));
    rules = [];
    written = [];
    runs = [];
    failWrites = false;
    failRules = false;
    evaluator = WorkflowEvaluator(
      database: database,
      workspaceId: workspaceId,
      rules: () async {
        if (failRules) throw StateError('rules unavailable');
        return rules;
      },
      writeActions: (envelopes) async {
        if (failWrites) throw StateError('ingest exploded');
        written.addAll(envelopes);
        return envelopes.map((envelope) => envelope.id).toSet();
      },
      makeEnvelope:
          ({
            required opType,
            required payload,
            required affectedNodeIds,
          }) async => envelope(
            opType,
            payload,
            affectedNodeIds: affectedNodeIds,
            client: rulesEngineClient,
          ),
      recordRun: runs.add,
    );
  });

  tearDown(() async {
    await database.close();
    AppDatabase.reset();
  });

  test(
    'matching create writes one rules-engine property action and audit',
    () async {
      await seedSchemas();
      rules = [paperRule()];
      const nodeId = '0192a000-0000-7000-8000-0000000000e1';
      final create = envelope(
        'object.create',
        OperationPayloads.objectCreate(
          objectId: nodeId,
          classIds: [paper],
          contentAst: const [
            {'type': 'text', 'text': 'A paper'},
          ],
        ),
        affectedNodeIds: [nodeId],
      );

      await applyAndEvaluate(create);

      expect(written, hasLength(1));
      expect(written.single.opType, 'property.set');
      expect(written.single.client, rulesEngineClient);
      expect(written.single.payload, {
        'objectId': nodeId,
        'propertySchemaId': flagSchema,
        'value': 'review',
        'idx': 0,
      });
      expect(runs, hasLength(1));
      expect(runs.single.outcome, 'actions_written');
      expect(runs.single.nodeId, nodeId);
      expect(runs.single.triggerEnvelopeId, create.id);
      expect(runs.single.actionsWritten, [
        {'opType': 'property.set', 'envelopeId': written.single.id},
      ]);
    },
  );

  test('audit includes only acknowledged action ids', () async {
    await seedSchemas();
    final base = paperRule();
    rules = [
      paperRule(actions: [...base.actions, ...base.actions]),
    ];
    evaluator = WorkflowEvaluator(
      database: database,
      workspaceId: workspaceId,
      rules: () async => rules,
      writeActions: (envelopes) async {
        written.addAll(envelopes);
        return {envelopes.first.id};
      },
      makeEnvelope:
          ({
            required opType,
            required payload,
            required affectedNodeIds,
          }) async => envelope(
            opType,
            payload,
            affectedNodeIds: affectedNodeIds,
            client: rulesEngineClient,
          ),
      recordRun: runs.add,
    );
    const nodeId = '0192a000-0000-7000-8000-0000000000f9';
    final create = envelope(
      'object.create',
      OperationPayloads.objectCreate(
        objectId: nodeId,
        classIds: [paper],
        contentAst: const [],
      ),
      affectedNodeIds: [nodeId],
    );

    await applyAndEvaluate(create);

    expect(written, hasLength(2));
    expect(runs.single.actionsWritten, [
      {'opType': 'property.set', 'envelopeId': written.first.id},
    ]);
  });

  test('criteria non-match writes and records nothing', () async {
    await seedSchemas();
    rules = [paperRule()];
    const nodeId = '0192a000-0000-7000-8000-0000000000e2';

    await applyAndEvaluate(
      envelope(
        'object.create',
        OperationPayloads.objectCreate(objectId: nodeId, contentAst: const []),
        affectedNodeIds: [nodeId],
      ),
    );

    expect(written, isEmpty);
    expect(runs, isEmpty);
  });

  test('class carrier fires once and its echo records skipped loop', () async {
    await seedSchemas();
    rules = [
      paperRule(
        id: '11111111-0000-7000-8000-0000000000a2',
        trigger: 'class.assign',
        actions: [
          WorkflowAction({'type': 'class.assign', 'classId': book}),
        ],
      ),
    ];
    const nodeId = '0192a000-0000-7000-8000-0000000000e3';
    final create = envelope(
      'object.create',
      OperationPayloads.objectCreate(
        objectId: nodeId,
        classIds: [paper],
        contentAst: const [],
      ),
      affectedNodeIds: [nodeId],
    );

    await applyAndEvaluate(create);
    expect(written.single.opType, 'object.create');
    expect(written.single.payload['classIds'], [book]);
    await applyAndEvaluate(written.single);
    await applyAndEvaluate(
      envelope(
        'object.create',
        OperationPayloads.objectCreate(
          objectId: '0192a000-0000-7000-8000-0000000000e4',
          contentAst: const [],
        ),
      ),
    );

    expect(written, hasLength(1));
    expect(runs.map((run) => run.outcome).toList()..sort(), [
      'actions_written',
      'skipped_loop',
    ]);
  });

  test('self-matching property action records skipped loop', () async {
    await seedSchemas();
    rules = [
      paperRule(
        id: '11111111-0000-7000-8000-0000000000a3',
        trigger: 'property.set',
        criteria: ast([
          {'type': 'property', 'schemaId': seedSchema, 'op': 'exists'},
        ]),
      ),
    ];
    const nodeId = '0192a000-0000-7000-8000-0000000000e5';
    await apply(
      envelope(
        'object.create',
        OperationPayloads.objectCreate(objectId: nodeId, contentAst: const []),
        affectedNodeIds: [nodeId],
      ),
    );

    await applyAndEvaluate(
      envelope(
        'property.set',
        OperationPayloads.propertySet(
          objectId: nodeId,
          propertySchemaId: seedSchema,
          value: 'seeded',
        ),
        affectedNodeIds: [nodeId],
      ),
    );
    await applyAndEvaluate(written.single);

    expect(written, hasLength(1));
    expect(runs.map((run) => run.outcome).toList()..sort(), [
      'actions_written',
      'skipped_loop',
    ]);
  });

  test('another rule at the action echo records depth cap', () async {
    await seedSchemas();
    rules = [
      paperRule(
        id: '11111111-0000-7000-8000-0000000000b2',
        trigger: 'property.set',
        criteria: ast([
          {'type': 'property', 'schemaId': hop1Schema, 'op': 'exists'},
        ]),
        actions: [
          WorkflowAction({
            'type': 'property.set',
            'propertySchemaId': hop2Schema,
            'value': 'chained',
            'idx': 0,
          }),
        ],
      ),
      paperRule(
        id: '11111111-0000-7000-8000-0000000000b1',
        trigger: 'property.set',
        criteria: ast([
          {'type': 'property', 'schemaId': seedSchema, 'op': 'exists'},
        ]),
        actions: [
          WorkflowAction({
            'type': 'property.set',
            'propertySchemaId': hop1Schema,
            'value': 'review',
            'idx': 0,
          }),
        ],
      ),
    ];
    const nodeId = '0192a000-0000-7000-8000-0000000000e6';
    await apply(
      envelope(
        'object.create',
        OperationPayloads.objectCreate(objectId: nodeId, contentAst: const []),
        affectedNodeIds: [nodeId],
      ),
    );
    await applyAndEvaluate(
      envelope(
        'property.set',
        OperationPayloads.propertySet(
          objectId: nodeId,
          propertySchemaId: seedSchema,
          value: 'seeded',
        ),
        affectedNodeIds: [nodeId],
      ),
    );
    expect(runs.where((run) => run.ruleId.endsWith('b2')), isEmpty);

    await applyAndEvaluate(written.single);

    final depthRuns = runs.where((run) => run.ruleId.endsWith('b2')).toList();
    expect(depthRuns, hasLength(1));
    expect(depthRuns.single.outcome, 'skipped_depth_cap');
    expect(written, hasLength(1));
  });

  test('failed actions are audited without throwing', () async {
    await seedSchemas();
    rules = [paperRule()];
    failWrites = true;
    const nodeId = '0192a000-0000-7000-8000-0000000000e7';

    await applyAndEvaluate(
      envelope(
        'object.create',
        OperationPayloads.objectCreate(
          objectId: nodeId,
          classIds: [paper],
          contentAst: const [],
        ),
        affectedNodeIds: [nodeId],
      ),
    );

    expect(runs.single.outcome, 'actions_failed');
    expect(runs.single.detail, contains('ingest exploded'));
  });

  test(
    'the same rule trigger and node evaluates once across batches',
    () async {
      await seedSchemas();
      rules = [paperRule()];
      const nodeId = '0192a000-0000-7000-8000-0000000000e9';
      final create = envelope(
        'object.create',
        OperationPayloads.objectCreate(
          objectId: nodeId,
          classIds: [paper],
          contentAst: const [],
        ),
        affectedNodeIds: [nodeId],
      );
      await apply(create);

      await evaluator.evaluate([create]);
      await evaluator.evaluate([create]);

      expect(written, hasLength(1));
      expect(runs, hasLength(1));
    },
  );

  test('disabled rules and unreadable definitions no-op safely', () async {
    await seedSchemas();
    rules = [paperRule(enabled: false)];
    const nodeId = '0192a000-0000-7000-8000-0000000000e8';
    final create = envelope(
      'object.create',
      OperationPayloads.objectCreate(
        objectId: nodeId,
        classIds: [paper],
        contentAst: const [],
      ),
      affectedNodeIds: [nodeId],
    );
    await applyAndEvaluate(create);
    rules = [paperRule()];
    failRules = true;
    await applyAndEvaluate(create);

    expect(written, isEmpty);
    expect(runs, isEmpty);
  });
}
