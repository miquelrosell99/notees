import 'dart:async';

import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:notees/data/local/app_database.dart';
import 'package:notees/data/repositories/node_cache_repository.dart';
import 'package:notees/data/repositories/sync_watermark_repository.dart';
import 'package:notees/domain/models/relay/hlc.dart';
import 'package:notees/domain/models/relay/operation_envelope.dart';
import 'package:notees/domain/models/relay/operation_payloads.dart';
import 'package:notees/domain/models/relay/payload_crypto.dart';
import 'package:notees/domain/services/relay_appliers.dart';
import 'package:notees/domain/services/sync_v2_service.dart';
import 'package:notees/domain/services/workflow_evaluator.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  const workspaceId = '10000000-0000-4000-8000-0000000000a1';
  const actorId = '30000000-0000-4000-8000-000000000001';
  const deviceId = '40000000-0000-4000-8000-000000000001';
  const classId = '20000000-0000-4000-8000-0000000000c1';
  const schemaId = '20000000-0000-4000-8000-0000000000d1';
  const nodeId = '20000000-0000-4000-8000-0000000000e1';
  const ruleId = '20000000-0000-4000-8000-0000000000a1';

  test(
    'remote trigger authors, acknowledges, and audits a native rule action',
    () async {
      final ffiDb = await databaseFactoryFfi.openDatabase(
        ':memory:',
        options: OpenDatabaseOptions(singleInstance: false),
      );
      final database = AppDatabase.fromDatabase(ffiDb);
      await database.initializeSchema();
      addTearDown(() => database.close());
      final cache = NodeCacheRepository(database);
      final appliers = RelayAppliers(cache);
      var clock = 0;
      OperationEnvelope envelope(String opType, Map<String, dynamic> payload) {
        clock += 1;
        return OperationEnvelope(
          id: '50000000-0000-4000-8000-${clock.toString().padLeft(12, '0')}',
          workspaceId: workspaceId,
          actorId: actorId,
          deviceId: deviceId,
          hlc: Hlc(physical: clock, logical: 0),
          affectedNodeIds: const [],
          opType: opType,
          payload: payload,
          timestamp: '2026-12-23T12:00:00.000Z',
        );
      }

      await appliers.apply(
        envelope(
          'class.create',
          OperationPayloads.classCreate(classId: classId, name: 'Paper'),
        ),
      );
      await appliers.apply(
        envelope(
          'propertySchema.create',
          OperationPayloads.propertySchemaCreate(
            propertySchemaId: schemaId,
            name: 'review',
            type: 'text',
          ),
        ),
      );
      final key = generateWorkspaceKey();
      final trigger = envelope(
        'object.create',
        OperationPayloads.objectCreate(
          objectId: nodeId,
          classIds: [classId],
          contentAst: const [
            {'type': 'text', 'text': 'A paper'},
          ],
        ),
      );
      final liveNodeId = '60000000-0000-4000-8000-000000000099';
      final liveTrigger = envelope(
        'object.create',
        OperationPayloads.objectCreate(
          objectId: liveNodeId,
          classIds: [classId],
          contentAst: const [
            {'type': 'text', 'text': 'Live paper'},
          ],
        ),
      );
      final sealedTrigger = await encryptEnvelope(key, trigger);
      final sealedLiveTrigger = await encryptEnvelope(key, liveTrigger);
      final pushed = <WireEnvelope>[];
      final uploadedRuns = <Map<String, dynamic>>[];
      final runPosted = Completer<void>();
      final dio = Dio(BaseOptions(baseUrl: 'https://notees.example.com/api'));
      dio.interceptors.add(
        InterceptorsWrapper(
          onRequest: (options, handler) {
            final response = switch ((options.method, options.path)) {
              ('GET', '/relay/v2/snapshot') => const {
                'snapshotId': null,
                'hasSnapshot': false,
                'restoreEpoch': 0,
                'upToSeq': null,
                'sealed': true,
                'storeSchemaVersion': 1,
                'latestSeq': 2,
              },
              ('POST', '/relay/v2/catch-up') => (options.data as Map)['afterSeq'] == 0
                ? {
                    'envelopes': [sealedTrigger.toJson()],
                    'seqs': {sealedTrigger.id: 1},
                    'nextAfterSeq': 1,
                    'hasMore': false,
                    'restoreEpoch': 0,
                    'totalRemaining': 1,
                  }
                : (options.data as Map)['afterSeq'] == 1
                ? {
                    'envelopes': [sealedLiveTrigger.toJson()],
                    'seqs': {sealedLiveTrigger.id: 2},
                    'nextAfterSeq': 2,
                    'hasMore': false,
                    'restoreEpoch': 0,
                    'totalRemaining': 1,
                  }
                : {
                    'envelopes': <dynamic>[],
                    'seqs': <String, int>{},
                    'nextAfterSeq': null,
                    'hasMore': false,
                    'restoreEpoch': 0,
                    'totalRemaining': 0,
                  },
              ('GET', '/workflows') => {
                'rules': [
                  {
                    'id': ruleId,
                    'workspaceId': workspaceId,
                    'name': 'Review papers',
                    'enabled': true,
                    'trigger': {'opType': 'object.create'},
                    'criteria': {
                      'version': 2,
                      'scope': {'type': 'entire_workspace'},
                      'root': {
                        'type': 'group',
                        'logic': 'and',
                        'children': [
                          {
                            'type': 'member',
                            'family': 'class',
                            'op': 'in',
                            'target': {
                              'mode': 'ids',
                              'ids': [classId],
                            },
                          },
                        ],
                      },
                    },
                    'actions': [
                      {
                        'type': 'property.set',
                        'propertySchemaId': schemaId,
                        'value': 'review',
                        'idx': 0,
                      },
                    ],
                    'createdAt': 0,
                    'updatedAt': 0,
                  },
                ],
              },
              ('POST', '/relay/v2/batch') => () {
                final body = (options.data as Map).cast<String, dynamic>();
                final rows = (body['envelopes'] as List)
                    .map(
                      (row) => WireEnvelope.fromJson(
                        (row as Map).cast<String, dynamic>(),
                      ),
                    )
                    .toList();
                pushed.addAll(rows);
                return {
                  'savedCount': rows.length,
                  'savedIds': rows.map((row) => row.id).toList(),
                };
              }(),
              ('POST', '/workflows/$ruleId/runs') => () {
                final body = (options.data as Map).cast<String, dynamic>();
                uploadedRuns.addAll(
                  (body['runs'] as List).map(
                    (row) => (row as Map).cast<String, dynamic>(),
                  ),
                );
                if (!runPosted.isCompleted) runPosted.complete();
                return {'ok': true, 'count': uploadedRuns.length};
              }(),
              _ => throw StateError(
                'Unexpected ${options.method} ${options.path}',
              ),
            };
            handler.resolve(Response(requestOptions: options, data: response));
          },
        ),
      );
      final sync = SyncV2Service(
        database: database,
        dio: dio,
        clientId: deviceId,
        snapshotUploadEnabled: false,
      )..workspaceKey = key;
      await sync.setWorkspaceId(workspaceId);

      await sync.pull();
      await sync.settleWorkflowEvaluations();
      await pumpEventQueue();
      expect(
        pushed,
        isEmpty,
        reason: 'cursor-zero initial bootstrap history must not fire rules',
      );
      expect(uploadedRuns, isEmpty);

      await sync.pull();
      await sync.settleWorkflowEvaluations();
      await runPosted.future.timeout(const Duration(seconds: 5));

      expect(pushed, hasLength(1));
      final action = await decryptEnvelope(key, pushed.single);
      expect(action.client, rulesEngineClient);
      expect(action.opType, 'property.set');
      expect(action.payload, {
        'objectId': liveNodeId,
        'propertySchemaId': schemaId,
        'value': 'review',
        'idx': 0,
      });
      expect(uploadedRuns.single, {
        'triggerEnvelopeId': liveTrigger.id,
        'nodeId': liveNodeId,
        'actionsWritten': [
          {'opType': 'property.set', 'envelopeId': action.id},
        ],
        'outcome': 'actions_written',
        'detail': null,
      });
      final properties = await cache.getEffectiveProperties(liveNodeId);
      final review = properties.singleWhere(
        (row) => row.propertySchemaId == schemaId,
      );
      expect(review.value, 'review');

      await sync.pull();
      await sync.settleWorkflowEvaluations();
      await pumpEventQueue();
      expect(
        pushed,
        hasLength(1),
        reason: 'an idempotent relay replay must not re-fire the rule',
      );
      await SyncWatermarkRepository(
        database,
      ).setRebuildPending(workspaceId, true);
      await sync.pull();
      await sync.settleWorkflowEvaluations();
      await pumpEventQueue();
      expect(
        pushed,
        hasLength(1),
        reason: 'a historical rebuild replay must not re-fire the rule',
      );
      expect(uploadedRuns, hasLength(1));
    },
  );
}
